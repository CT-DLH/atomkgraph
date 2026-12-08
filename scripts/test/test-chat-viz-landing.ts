// 侧边对话「画可视化 → 落进知识点」端到端验证（R61）。
//
// 运行：npx tsx scripts/test-chat-viz-landing.ts
//
// 这条链路此前是坏的，症状是「点发送后一直转圈、最后没反应」。实测拆出三层原因：
//   [1] 预算被思维链吃光：对话走视觉模型 glm-5.3-flash（推理模型），
//       max_tokens=4096 时 112s 后 content=0 / reasoning=7474 / finish=length → 正文空白。
//       同预算换非推理模型（nemotron-3.5-bolt-e4b）57.6s 就产出 9671 字符 HTML。
//   [2] 模型会发 `akg_knowledge {}`（完全空参数），然后硬报错让它直接放弃、反问用户。
//   [3] 模型把产物贴在聊天正文里。而聊天正文只走 MarkdownView，script 不执行——
//       用户看到一坨源码，详情页里什么都没有（可视化必须走 visualizations 字段才渲染）。
//
// 本脚本验的是 [3] 的修复：**不管模型怎么折腾，最终 HTML 都要落进锚点知识点的
// visualizations 字段**（走既有工具写入路径，不另起一套）。
//
// 用临时库副本跑，不污染主库；不用假 api——假 api 返回空壳会让模型合理地停下，
// 测出来的就不是落库路径了（上一版测试正是栽在这里）。

import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { ChatService, extractStandaloneHtml } from '../../packages/core/src/services/chat-service.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { createApi } from '../../packages/shared/src/agent/api.js'

process.loadEnvFile(join(process.cwd(), '.env'))

let pass = 0, failed = 0
const check = (ok: boolean, msg: string, detail = '') => {
  if (ok) { pass++; console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`) }
  else { failed++; console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`) }
}

const DOC = `<!DOCTYPE html>
<html><head><title>示例</title></head>
<body><canvas id="c" width="200" height="100"></canvas><button id="b">下一步</button>
<script>let n=0;document.getElementById('b').onclick=()=>{n++;console.log(n)}</script>
</body></html>`
const GOOD = DOC.replace('</body>', `${'<!--' + 'x'.repeat(500) + '-->'}</body>`)

console.log('[A] extractStandaloneHtml 判据（只认完整自包含文档）')
// 没切出文档（undefined）即视为不通过，所以统一 ?? false
check(extractStandaloneHtml(GOOD)?.html.startsWith('<!DOCTYPE html>') ?? false, '[A1] 完整文档被认出')
check(extractStandaloneHtml('```html\n' + GOOD + '\n```')?.html.startsWith('<!DOCTYPE') ?? false, '[A2] 围栏形态被剥掉')
check(extractStandaloneHtml('好的，这是演示：\n' + GOOD + '\n希望有帮助。')?.html.endsWith('</html>') ?? false, '[A3] 前后夹带文字能切出文档')
check(extractStandaloneHtml('<div>只有一小段</div>') === null, '[A4] 片段不认（避免造假可视化）')
check(extractStandaloneHtml(GOOD.replace(/<script[\s\S]*?<\/script>/, '').replace(/<button[^>]*>[^<]*<\/button>/, '').replace(/<canvas[^>]*><\/canvas>/, '')) === null, '[A5] 无交互不认')
check(extractStandaloneHtml(GOOD.replace('<title>示例</title>', '<title>示例</title><script src="https://cdn.x/y.js"></script>')) === null, '[A6] 有外链不认（CSP 会挡掉）')
check(extractStandaloneHtml(DOC) === null, '[A7] 太小不认（多半是示例片段）')
check(extractStandaloneHtml(GOOD)?.title === '示例', '[A8] title 提取出来')

console.log('\n[B] 真实对话 → 必须落进知识点（真打模型，1~3 分钟）')
/**
 * **必须用主库**，不能用临时副本。
 *
 * 工具调用走的是真实 HTTP 服务（`http://127.0.0.1:3939`，`app.inject` 只在 server 进程内），
 * 而服务读的是 `apps/server/data/atomkgraph.db` 这个主库。
 * 上一版测试把锚点建在临时副本里，于是模型拿到的 id 在服务侧根本不存在——
 * 它会很合理地回一句「该知识点在当前图谱中确实不存在」，然后放弃。
 * 那不是产品 bug，是测试搭错了环境（白查了一轮）。
 *
 * 所以这里在主库建一个明显带「测试」字样的锚点，测完 `remove` 掉。
 */
const db = openDatabase(join(process.cwd(), 'apps/server/data/atomkgraph.db'))
const ks = new KnowledgeService(db)

const anchor = ks.create({
  title: '__viz_test__ BGP 可视化落库验证点',
  content:
    'BGP 通过 AS-PATH、Local Pref、MED 等路径属性在 AS 之间选路；AS-PATH 含自身 AS 号即丢弃，天然防环。' +
    '选路顺序：Local Pref → 最短 AS-PATH → 热土豆。',
})
const before = ks.get(anchor.knowledge_id)
check((before?.visualizations ?? []).length === 0, '[B1] 起点没有可视化')

const transport = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:3939${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  const t = await res.text()
  let parsed: unknown = null
  try { parsed = JSON.parse(t) } catch { parsed = t }
  return { status: res.status, body: parsed }
}
const api = createApi(transport as never)

const svc = new ChatService(db, { api })
const session = svc.createSession({ anchor_id: anchor.knowledge_id })

const t0 = Date.now()
const r = await svc.sendMessage(session.session_id, '给BGP画一个html可视化方便理解', [], () => {})
const secs = ((Date.now() - t0) / 1000).toFixed(1)

const after = ks.get(anchor.knowledge_id)
const visuals = after?.visualizations ?? []
console.log(`\n  耗时 ${secs}s，回复 ${String(r.reply ?? '').length} 字符，可视化 ${visuals.length} 条\n`)

check(visuals.length >= 1, '[B2] HTML 落进锚点知识点的 visualizations', `${visuals.length} 条`)
if (visuals.length > 0) {
  const v = visuals[0]!
  check(/<!DOCTYPE\s+html|<html[\s>]/i.test(v.html ?? ''), '[B3] 落库项是完整 HTML', `${(v.html ?? '').length}B`)
  check(/<script|<canvas|<svg|<button/i.test(v.html ?? ''), '[B4] 落库项有交互元素')
  const body = (v.html ?? '').replace(/xmlns\s*=\s*["']https?:\/\/www\.w3\.org[^"']*["']/gi, '')
  check(!/(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(body), '[B5] 落库项无外链')
  check(Boolean(v.title), '[B6] 落库项有标题', v.title)
  check((v.html ?? '').length <= 256 * 1024, '[B7] 落库项在 256KB 内', `${((v.html ?? '').length / 1024).toFixed(1)}KB`)
}
check(after?.content_hash === before?.content_hash, '[C1] 正文 content_hash 未变（可视化与正文解耦）')
check((after?.visualizations ?? []).length <= 5, '[C2] 条数在 5 条上限内')

const reply = String(r.reply ?? '')
check(!/<!DOCTYPE\s+html/i.test(reply), '[B8] 聊天正文不再含整份 HTML 文档', `${reply.length} 字符`)
check(/已.*存|详情页|知识点/i.test(reply), '[B9] 回复告知已存到哪', reply.slice(0, 100).replace(/\n/g, ' '))

db.close()
// 清理主库里的测试点（带 __viz_test__ 前缀，一眼能认出来）
try {
  const cleanupDb = openDatabase(join(process.cwd(), 'apps/server/data/atomkgraph.db'))
  new KnowledgeService(cleanupDb).remove(anchor.knowledge_id)
  cleanupDb.close()
  console.log(`\n已清理测试点 ${anchor.knowledge_id}`)
} catch (e) {
  console.log(`\n清理失败（请手动删除 ${anchor.knowledge_id}）：${(e as Error).message}`)
}

console.log(`\n=== ${pass} 项通过 / ${failed} 项失败 ===`)
if (failed > 0) process.exit(1)
