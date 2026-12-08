// 侧边对话工具面修复（R60 日志分析）测试。
//
// 运行：npx tsx scripts/test-chat-tools.ts
//
// 这批断言全部来自 `docs/19-侧边对话日志分析.md` 里实测到的真实失败，
// 不是凭空设计的「应该怎样」——每一条都对应日志里确实发生过的白跑一轮：
//   [A] 必填参数不可见：合并工具 schema 的 required 只有 action，
//       模型看不到 similar 要 content，只能靠试错（日志 8 次报错里 5 次这类）
//   [B] similar 传 query 被拒：同一个工具里 search 用 query、similar 用 content
//   [C] root_id 落空误报「知识图谱为空」：库里有 994 个节点，模型却以为空了而停止下钻
//   [D] knowledge_type 写 method/concept/theorem 被拒，报错不给替代建议
import { createToolCatalog } from '../../packages/shared/src/agent/catalog.js'
import type { ToolDef } from '../../packages/shared/src/agent/types.js'
import type { Api } from '../../packages/shared/src/agent/api.js'
import { suggestKnowledgeType, knowledgeTypeHint, KNOWLEDGE_TYPES, KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { ChatService } from '../../packages/core/src/services/chat-service.js'
import { openDatabase } from '../../packages/core/src/db/connection.js'

let pass = 0
let failed = 0
const check = (ok: boolean, msg: string, detail = '') => {
  if (ok) { pass++; console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`) }
  else { failed++; console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`) }
}

// handler 的返回值是 unknown（工具面前后端共用同一份定义），取值一律走收窄：拿不到就给空串，
// 让失败信息是「期望的文案不在」而不是「Cannot read property of undefined」。
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 取工具：目录装配坏了就该立刻停，别让后续断言在 undefined 上崩出天书。 */
function pick(tools: ToolDef[], name: string): ToolDef {
  const t = tools.find((x) => x.name === name)
  if (!t) {
    check(false, `[0] 工具目录里没有 ${name}（目录装配坏了，后续断言全部无意义）`)
    process.exit(1)
  }
  return t
}

// 伪造 api：记录调用，供断言
const calls: Array<{ name: string; arg: Record<string, unknown> }> = []
// 动态代理无法静态满足 Api 的 70 个方法，此处的断言是刻意的：运行时行为由下面的 get 陷阱决定，
// 断言只影响类型检查，不改任何被测代码。
const api = new Proxy(
  {},
  {
    get: (_t, name) => (arg: Record<string, unknown>) => {
      calls.push({ name: String(name), arg })
      if (String(name) === 'knowledgeOutline') {
        // 模拟：给了 root_id 就返回空 roots；没给就返回真实根
        if (arg?.rootId) {
          return Promise.resolve({
            roots: [], total_nodes: 994, returned_nodes: 0,
            depth_limit: 2, children_limit: 20, filter: null,
          })
        }
        return Promise.resolve({
          roots: [
            { id: 'kn_1057de1cb65242f4', title: '数学', child_count: 8 },
            { id: 'kn_5bd4794f10b444dd', title: '计算机', child_count: 5 },
          ],
          total_nodes: 994, returned_nodes: 2, depth_limit: 1, children_limit: 1, filter: null,
        })
      }
      return Promise.resolve({ ok: true })
    },
  },
) as unknown as Api

const { tools } = createToolCatalog(api)

console.log('\n[A] 逐动作必填写进 action.description')
const q = pick(tools, 'akg_question')
// inputSchema.properties 是动态结构（工具定义前后端共用一份），本文件只关心 action 的 description，
// 就按这一处需要收窄
const actionDesc = str((q.inputSchema.properties as Record<string, { description?: unknown }>).action?.description)
check(actionDesc.includes('各动作的必填参数'), '[A1] action 描述里带「逐动作必填」说明')
check(/similar→[^；]*content/.test(actionDesc), '[A2] similar 的必填 content 可见', actionDesc.match(/similar→[^；]*/)?.[0])
check(/detail→[^；]*question_id/.test(actionDesc), '[A3] detail 的必填 question_id 可见', actionDesc.match(/detail→[^；]*/)?.[0])
check(actionDesc.includes('(无)'), '[A4] 无必填的动作标成 (无)（不留空档）')

console.log('\n[B] query → content 别名兜底')
{
  let err: Error | null = null
  try {
    await q.handler({ action: 'similar', query: '求极限' })
  } catch (e) { err = e as Error }
  check(err === null, '[B1] similar 传 query 不再被拒（自动当 content）', err ? String(err.message) : '')
  const call = calls.filter((c) => c.name === 'similarQuestions').pop()
  check(call?.arg?.content === '求极限', '[B2] query 的值确实传到了 content', JSON.stringify(call?.arg ?? {}))
}
{
  // content 显式给出时，别名不覆盖它
  let err = null
  try { await q.handler({ action: 'similar', content: '真值', query: '别名' }) } catch (e) { err = e }
  const call = calls.filter((c) => c.name === 'similarQuestions').pop()
  check(call?.arg?.content === '真值', '[B3] 同时给 content 与 query 时以 content 为准', String(call?.arg?.content))
}
{
  // 两个都没给：仍要报错，且点明字段
  let msg = ''
  try { await q.handler({ action: 'similar' }) } catch (e) { msg = String((e as Error).message) }
  check(msg.includes('content'), '[B4] 两个都没给时仍报错并点明 content', msg)
}

console.log('\n[C] root_id 落空：区分「库空」与「id 不存在」')
const tree = pick(tools, 'akg_knowledge_query')
{
  calls.length = 0
  const text = str(await tree.handler({ action: 'tree', root_id: '__math__', filter: '积分', depth: 3 }))
  check(!/知识图谱为空/.test(text), '[C1] 不再误报「知识图谱为空」', text.split('\n')[0])
  check(/不存在/.test(text) && /994/.test(text), '[C2] 明说 root_id 不存在且库里有 994 个节点')
  check(/数学=kn_1057de1cb65242f4/.test(text), '[C3] 回给可用根节点（含 id）', text.match(/可用根节点：[^\n]*/)?.[0]?.slice(0, 90))
  check(/kn_xxx/.test(text), '[C4] 提示 id 形如 kn_xxx（堵住编造 UUID 那条路）')
  check(calls.filter((c) => c.name === 'knowledgeOutline').length === 2, '[C5] 落空时补打了一次顶层接口', String(calls.length))
}
{
  // 不给 root_id 且库真的空 → 保留「空」文案
  // 动态代理无法静态满足 Api 的 70 个方法，断言是刻意的（同上方 api）
  const emptyApi = new Proxy({}, { get: () => () => Promise.resolve({ roots: [], total_nodes: 0, returned_nodes: 0, depth_limit: 2, children_limit: 20, filter: null }) }) as unknown as Api
  const et = pick(createToolCatalog(emptyApi).tools, 'akg_knowledge_query')
  const text = str(await et.handler({ action: 'tree' }))
  check(/知识图谱为空/.test(text), '[C6] 真的是空库时仍说「为空」', text)
}
{
  // root_id 有效时不打第二次
  calls.length = 0
  const okApi = new Proxy({}, { get: () => (arg: Record<string, unknown>) => Promise.resolve(arg?.rootId ? { roots: [{ id: arg.rootId, title: '数学', child_count: 2 }], total_nodes: 994, returned_nodes: 1, depth_limit: 2, children_limit: 20, filter: null } : {}) }) as unknown as Api
  const ot = pick(createToolCatalog(okApi).tools, 'akg_knowledge_query')
  const text = str(await ot.handler({ action: 'tree', root_id: 'kn_1057de1cb65242f4' }))
  check(/数学/.test(text) && calls.length === 0, '[C7] root_id 有效时不多打接口（零额外成本）', String(calls.length))
}

console.log('\n[D] knowledge_type 报错给替代建议')
check(suggestKnowledgeType('method') === 'skill', '[D1] method → 建议 skill', suggestKnowledgeType('method'))
check(suggestKnowledgeType('problem') === 'skill', '[D2] problem → 建议 skill')
check(suggestKnowledgeType('concept') === 'fact', '[D3] concept → 建议 fact')
check(suggestKnowledgeType('  THEOREM ') === 'fact', '[D4] 大小写/空白归一', suggestKnowledgeType('  THEOREM '))
check(suggestKnowledgeType('mechanism') === '', '[D5] 合法值不给建议（不该乱指路）', JSON.stringify(suggestKnowledgeType('mechanism')))
check(suggestKnowledgeType('随便编的') === '', '[D6] 认不出的词不给建议')
check(KNOWLEDGE_TYPES.length === 5, '[D7] 合法枚举仍是 5 个（判据没被放宽）', KNOWLEDGE_TYPES.join('/'))
check(
  knowledgeTypeHint('method') === '；你要的是不是 "skill"？' && knowledgeTypeHint('mechanism') === '',
  '[D8] knowledgeTypeHint 拼句正确、合法值不拼句',
  JSON.stringify(knowledgeTypeHint('method')),
)

// [D9] 端到端：真的走一次 create，确认报错里带上建议
{
  const ks = new KnowledgeService(openDatabase(':memory:'))
  let msg = ''
  try {
    ks.create({ title: '方法类内容', content: 'x', knowledge_type: 'method' as never })
  } catch (e) { msg = String((e as Error).message) }
  check(/允许值：.*skill/.test(msg) && /是不是 "skill"/.test(msg), '[D9] create 报错同时给出合法列表与替代建议', msg)
  let msg2 = ''
  try {
    ks.create({ title: '不认识的词', content: 'x', knowledge_type: '随便编的' as never })
  } catch (e) { msg2 = String((e as Error).message) }
  check(!/是不是/.test(msg2), '[D10] 认不出的词只列合法值、不乱猜', msg2)
}

// ───────────────────────────────────────────────────────────────────────────
// [E] 锚点上下文必须带真实 id
//
// 日志里模型编了个 uuid（`7c0c5bd0-…`）当 knowledge_id 去调 neighborhood ——
// 原因是锚点上下文只注入了标题链（「数学 / 微积分 / 泰勒展开」），
// 锚点自己的 id **从没进过上下文**，模型没有可抄的就自己造。
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 锚点 id 注入（防编造）')
{
  const db = openDatabase(process.env.AKG_TEST_DB ?? 'apps/server/data/atomkgraph.db')
  const anchor = db
    .prepare(`SELECT knowledge_id, title FROM knowledge WHERE deleted_at IS NULL AND parent_id IS NOT NULL LIMIT 1`)
    .get() as { knowledge_id: string; title: string } | undefined

  if (!anchor) {
    check(false, '[E0] 找不到可用于测试的锚点（需要一个有父节点的知识点）')
  } else {
    // 动态代理无法静态满足 Api 的 70 个方法，断言是刻意的（同上方 api）
    const api = new Proxy({}, { get: () => () => ({}) }) as unknown as Api
    const svc = new ChatService(db, { api })
    const session = svc.createSession({ anchor_id: anchor.knowledge_id })
    const prompt = await (svc as unknown as {
      buildPrompt: (s: unknown) => Promise<Array<{ role: string; content: unknown }>>
    }).buildPrompt(svc.getSession(session.session_id)!.session)

    const anchorMsg = prompt.find((m) => m.role === 'system' && String(m.content).includes('锚点自身 id'))
    check(Boolean(anchorMsg), '[E1] 锚点系统消息里含「锚点自身 id」')
    if (anchorMsg) {
      const text = String(anchorMsg.content)
      check(text.includes(anchor.knowledge_id), '[E2] 锚点 id 真的出现在上下文里', anchor.knowledge_id)
      check(/其直接子节点（标题\(id\)）：/.test(text), '[E3] 子节点以「标题(id)」形式给出（省一次 neighborhood）')
      check(/不要自己造/.test(text), '[E4] 明确禁止编造 id')
      const kidIds = [...text.matchAll(/\(kn_[0-9a-f]+\)/g)].map((m) => m[0].slice(1, -1))
      const real = kidIds.filter((id) => db.prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ?').get(id))
      check(kidIds.length === 0 || real.length === kidIds.length, '[E5] 列出的子节点 id 全部真实存在', `${real.length}/${kidIds.length}`)
    }
    const sys = String(prompt[0]?.content ?? '')
    check(sys.includes('绝不许自己编'), '[E6] 系统提示词含「id 不许自己编」')
    check(sys.includes('similar'), '[E7] 系统提示词点名 similar 要 content')
    check(sys.includes('mechanism'), '[E8] 系统提示词列出 5 个 knowledge_type')
  }
  db.close()
}

console.log(`\n=== ${pass} 项通过 / ${failed} 项失败 ===`)
if (failed > 0) process.exit(1)
