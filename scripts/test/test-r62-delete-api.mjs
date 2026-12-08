// R62 知识点删除的 **API 语义钉子**（真库副本 + app.inject，不占端口、不污染真库）
//
// 为什么后端已经实测正确还要写这个脚本：
//   删除是**结构性不可逆**操作。「今天是对的」不等于「以后不会被改坏」——
//   一次 refactor 就可能把「子节点上提」改成「直接丢孤儿」，把 dry_run 改成
//   「其实也写了库」，把软删改成硬删（丢掉可追溯性）。这些退化在手工点几下时
//   几乎看不见，但在真库上是不可逆的数据损失。所以在这里把语义钉死。
//
// 覆盖：
//   §1 dry_run 预检：返回**全量**影响面，且库里一个字节没动（逐字段对比前后快照）
//   §2 真删是**软删**：节点读不到（404），但行还在、deleted_at 有值（不是硬删）
//   §3 affected_relations 如实反映（造 2 条边：1 入 1 出，都要报出来）
//   §4 子节点上提祖父（本次核心语义）：mid 删掉后 leaf 的 parent_id 变成 root
//   §5 顶层节点删除：子节点变顶层（parent_id→null），不是丢孤儿
//   §6 404 分支：不存在的 id / 已软删的 id 都返回 404 + 非空 error
//   §7 账目平衡：reparented_children 与实际被上提的行数一致；无子节点时为空数组
//   §8 dry_run 与 migrate_relations_to 互斥（迁移是写操作，不能假装预检）
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/test-r62-delete-api.mjs
//
// ⚠️ 数据策略：本脚本把**真库副本**拷到临时目录再跑，结束时连副本一起删除。
//    因此它既不会污染真库，也不受「上一轮残留」影响。断言一律用**相对差值**
//    （前后对比），绝不硬编码「库里总共有 N 个节点」这种全局数字——真库数据会变，
//    硬编码必然假失败（R61 §8 的教训）。
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApp } from '../../apps/server/src/app.js'

let pass = 0
let fail = 0
function assert(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  ✅ ${label}`)
  } else {
    fail++
    console.error(`  ❌ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
}

const src = join(process.cwd(), 'apps/server/data/atomkgraph.db')
if (!existsSync(src)) {
  console.error(`真库不存在：${src}`)
  process.exit(1)
}
const dst = join(tmpdir(), `akg-r62api-${Date.now()}.db`)
copyFileSync(src, dst)
for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext)

const { app, db, close } = createApp({ dbPath: dst })

const get = async (url) => {
  const r = await app.inject({ method: 'GET', url })
  let body = null
  try {
    body = JSON.parse(r.body)
  } catch {
    body = r.body
  }
  return { status: r.statusCode, body }
}
const send = async (method, url, payload) => {
  const r = await app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) })
  let body = null
  try {
    body = JSON.parse(r.body)
  } catch {
    body = r.body
  }
  return { status: r.statusCode, body }
}

/** 直读库里的原始行——**绕过 service**，才能证明「没写库」而不是「service 说自己没写」。 */
const rawRow = (id) =>
  db
    .prepare('SELECT knowledge_id, parent_id, deleted_at FROM knowledge WHERE knowledge_id = ?')
    .get(id)
const liveCount = () => db.prepare('SELECT COUNT(*) n FROM knowledge WHERE deleted_at IS NULL').get().n
const relCount = () => db.prepare('SELECT COUNT(*) n FROM relation').get().n

const mk = async (title, parent_id) => {
  const r = await send('POST', '/api/knowledge', { title, content: `${title} 的正文。`, parent_id: parent_id ?? null })
  if (r.status !== 200 || !r.body?.knowledge_id) {
    console.error(`被试节点创建失败：${title} → ${r.status} ${JSON.stringify(r.body)}`)
    process.exit(1)
  }
  return r.body.knowledge_id
}

try {
  // =========================================================================
  console.log('\n[R62-API] 被试结构：root → mid → (leaf1, leaf2)，外加两个关系对端')
  // =========================================================================
  const tok = `r62api${Date.now().toString(36)}`
  const root = await mk(`__R62 API root ${tok}__`, null)
  const mid = await mk(`__R62 API mid ${tok}__`, root)
  const leaf1 = await mk(`__R62 API leaf1 ${tok}__`, mid)
  const leaf2 = await mk(`__R62 API leaf2 ${tok}__`, mid)
  const peer1 = await mk(`__R62 API peer1 ${tok}__`, null)
  const peer2 = await mk(`__R62 API peer2 ${tok}__`, null)

  // 建立时即确认层级真的落对了（否则后面「上提」断言可能在错误前提上空转）
  assert(rawRow(leaf1).parent_id === mid && rawRow(leaf2).parent_id === mid, '0-1 leaf1/leaf2 建在 mid 下')
  assert(rawRow(mid).parent_id === root, '0-2 mid 建在 root 下')

  // 两条边：peer1 →(prerequisite) mid（入边）、mid →(related) peer2（出边）
  const relIn = await send('POST', '/api/relations', {
    source_id: peer1,
    target_id: mid,
    relation_type: 'prerequisite',
  })
  const relOut = await send('POST', '/api/relations', {
    source_id: mid,
    target_id: peer2,
    relation_type: 'related',
  })
  const relInId = relIn.body?.relation_id
  const relOutId = relOut.body?.relation_id
  assert(!!relInId && !!relOutId, '0-3 两条被试关系建立成功', { relIn, relOut })

  // =========================================================================
  console.log('\n[R62-API] §1 dry_run 预检：算得全、但不落刀')
  // =========================================================================
  // 「一个字节没动」必须逐字段证明，不能只看 HTTP 200。
  const snap = () => ({
    live: liveCount(),
    rels: relCount(),
    mid: rawRow(mid),
    leaf1: rawRow(leaf1),
    leaf2: rawRow(leaf2),
  })
  const before = snap()

  const dry = await send('DELETE', `/api/knowledge/${mid}?dry_run=true`)
  assert(dry.status === 200, '1-1 dry_run 返回 200', dry.status)
  assert(dry.body?.dry_run === true, '1-2 响应显式标记 dry_run=true（调用方能分辨预检与真删）', dry.body?.dry_run)
  assert(dry.body?.ok === true, '1-3 ok=true')
  assert(
    Array.isArray(dry.body?.reparented_children) &&
      dry.body.reparented_children.length === 2 &&
      dry.body.reparented_children.includes(leaf1) &&
      dry.body.reparented_children.includes(leaf2),
    '1-4 reparented_children 是**全量** 2 个子节点（不截断、不遗漏）',
    dry.body?.reparented_children,
  )
  assert(
    Array.isArray(dry.body?.affected_relations) && dry.body.affected_relations.length === 2,
    '1-5 affected_relations 报出 2 条边（1 入 1 出）',
    dry.body?.affected_relations?.length,
  )
  assert(
    [relInId, relOutId].every((rid) => (dry.body?.affected_relations ?? []).some((r) => r.relation_id === rid)),
    '1-6 两条边正是建的那两条（入边 + 出边都在，没漏读入边）',
    (dry.body?.affected_relations ?? []).map((r) => r.relation_id),
  )

  const afterDry = snap()
  assert(
    JSON.stringify(before) === JSON.stringify(afterDry),
    '1-7 预检后库状态**逐字段完全一致**（活节点数 / 关系数 / mid 与两个 leaf 的 parent_id+deleted_at）',
    { before, afterDry },
  )
  assert(afterDry.mid.deleted_at === null, '1-8 预检后 mid 的 deleted_at 仍为 null（没被软删）')
  assert(
    (await get(`/api/knowledge/${mid}`)).status === 200,
    '1-9 预检后 mid 仍可正常读取',
  )

  // 预检可反复调用且结果稳定（幂等，无隐藏副作用）
  const dry2 = await send('DELETE', `/api/knowledge/${mid}?dry_run=true`)
  assert(
    JSON.stringify(dry2.body?.reparented_children?.slice().sort()) ===
      JSON.stringify(dry.body?.reparented_children?.slice().sort()),
    '1-10 反复预检结果稳定（幂等）',
  )

  // =========================================================================
  console.log('\n[R62-API] §8 dry_run 与 migrate_relations_to 互斥')
  // =========================================================================
  // 迁移本身是写操作，若允许「dry_run + migrate」就等于承诺「什么都不改」却偷偷改库。
  const dryMigrate = await send('DELETE', `/api/knowledge/${mid}?dry_run=true&migrate_relations_to=${peer2}`)
  assert(dryMigrate.status === 400, '8-1 dry_run + migrate_relations_to → 400（拒绝假装预检）', dryMigrate.status)
  assert(
    typeof dryMigrate.body?.error === 'string' && dryMigrate.body.error.length > 0,
    '8-2 400 带非空 error 说明原因',
    dryMigrate.body?.error,
  )
  assert(
    JSON.stringify(snap()) === JSON.stringify(before),
    '8-3 被拒的请求没有产生任何写入',
  )

  // =========================================================================
  console.log('\n[R62-API] §6 404 分支（在真删之前先验不存在的情况）')
  // =========================================================================
  const ghost = await send('DELETE', '/api/knowledge/kn_r62_does_not_exist')
  assert(ghost.status === 404, '6-1 删不存在的 id → 404', ghost.status)
  assert(
    typeof ghost.body?.error === 'string' && ghost.body.error.length > 0,
    '6-2 404 带非空 error（不是空 body 让调用方猜）',
    ghost.body,
  )

  // =========================================================================
  console.log('\n[R62-API] §2/§3/§4 真删：软删 + 影响面 + 子节点上提祖父')
  // =========================================================================
  const del = await send('DELETE', `/api/knowledge/${mid}`)
  assert(del.status === 200 && del.body?.ok === true, '2-1 真删返回 200 ok=true', del.status)
  assert(del.body?.dry_run === undefined, '2-2 真删响应不含 dry_run 标记（与预检可区分）', del.body?.dry_run)
  assert(
    Array.isArray(del.body?.reparented_children) && del.body.reparented_children.length === 2,
    '2-3 真删回报 reparented_children 2 个',
    del.body?.reparented_children,
  )
  assert(
    Array.isArray(del.body?.affected_relations) && del.body.affected_relations.length === 2,
    '3-1 affected_relations 如实反映 2 条边（与预检一致）',
    del.body?.affected_relations?.length,
  )

  // —— 软删而非硬删：这是可追溯性 / 防 AI 重复生成的基础 ——
  const row = rawRow(mid)
  assert(!!row, '2-4 行**仍存在**（不是硬删）', row)
  assert(!!row && row.deleted_at !== null, '2-5 deleted_at 有值（软删标记已写）', row?.deleted_at)
  assert((await get(`/api/knowledge/${mid}`)).status === 404, '2-6 软删后节点读不到 → 404')

  // 已软删的 id 再删一次仍走 404（幂等且不报 500）
  const delAgain = await send('DELETE', `/api/knowledge/${mid}`)
  assert(delAgain.status === 404, '6-3 重复删已软删的 id → 404（不 500、不假装成功）', delAgain.status)

  // —— §4 核心：子节点上提到**祖父**（root），不是丢孤儿、也不是留在已删的 mid 下 ——
  assert(
    rawRow(leaf1).parent_id === root && rawRow(leaf2).parent_id === root,
    '4-1 ✅核心：leaf1/leaf2 的 parent_id 已变成**祖父 root**（删除不留孤儿）',
    { leaf1: rawRow(leaf1).parent_id, leaf2: rawRow(leaf2).parent_id, root },
  )
  assert(
    rawRow(leaf1).deleted_at === null && rawRow(leaf2).deleted_at === null,
    '4-2 子节点**自身没被连坐软删**（只是换爹）',
  )
  assert((await get(`/api/knowledge/${leaf1}`)).status === 200, '4-3 上提后 leaf1 仍可正常读取')
  assert((await get(`/api/knowledge/${leaf2}`)).status === 200, '4-4 上提后 leaf2 仍可正常读取')

  // 死边语义（routes.ts:626-631 明确记载的行为）：软删节点的边**不被清理**，
  // 仍指向已删节点；调用方要靠 affected_relations / hint 自己决定要不要迁移。
  const midRels = await get(`/api/knowledge/${mid}/relations`)
  assert(
    Array.isArray(midRels.body) && midRels.body.length === 2,
    '3-2 边未被静默清理（仍指向已软删节点 = 死边，与路由文档一致）',
    Array.isArray(midRels.body) ? midRels.body.length : midRels.body,
  )
  assert(
    typeof del.body?.hint === 'string' && del.body.hint.length > 0,
    '3-3 真删响应带 hint 告诉调用方死边怎么处理（不是静默丢弃）',
    del.body?.hint,
  )
  // 无死边时不应出现「有 N 条关系已失效」的误导性提示
  const lonely = await mk(`__R62 API lonely ${tok}__`, null)
  const cleanDel = await send('DELETE', `/api/knowledge/${lonely}`)
  assert(
    cleanDel.status === 200 && cleanDel.body?.affected_relations?.length === 0,
    '3-4 删无关系的节点 → affected_relations = []',
    cleanDel.body?.affected_relations,
  )

  // =========================================================================
  console.log('\n[R62-API] §5 顶层节点删除：子节点变**顶层**（parent_id→null）')
  // =========================================================================
  const delRoot = await send('DELETE', `/api/knowledge/${root}`)
  assert(delRoot.status === 200, '5-1 删除顶层 root 返回 200', delRoot.status)
  assert(
    Array.isArray(delRoot.body?.reparented_children) && delRoot.body.reparented_children.length === 2,
    '5-2 root 的子节点（已上提过来的 leaf1/leaf2）被报为上提对象',
    delRoot.body?.reparented_children,
  )
  assert(
    rawRow(leaf1).parent_id === null && rawRow(leaf2).parent_id === null,
    '5-3 ✅核心：顶层节点删除后，子节点 parent_id→null（变顶层，不是丢孤儿）',
    { leaf1: rawRow(leaf1).parent_id, leaf2: rawRow(leaf2).parent_id },
  )
  assert(!!rawRow(root) && rawRow(root).deleted_at !== null, '5-4 root 也是软删（行保留）')

  // =========================================================================
  console.log('\n[R62-API] §7 账目平衡：无子节点时 reparented_children 必须为空数组')
  // =========================================================================
  const delLeaf = await send('DELETE', `/api/knowledge/${leaf1}`)
  assert(
    Array.isArray(delLeaf.body?.reparented_children) && delLeaf.body.reparented_children.length === 0,
    '7-1 删无子节点的 leaf1 → reparented_children = []（不是 undefined、不是漏字段）',
    delLeaf.body?.reparented_children,
  )
  // 上提行数 == 回报个数：再验一次 mid 场景的账（用新建的等价结构重放）
  const a = await mk(`__R62 API acct-a ${tok}__`, null)
  const b1 = await mk(`__R62 API acct-b1 ${tok}__`, a)
  const b2 = await mk(`__R62 API acct-b2 ${tok}__`, a)
  const b3 = await mk(`__R62 API acct-b3 ${tok}__`, a)
  const acctDel = await send('DELETE', `/api/knowledge/${a}`)
  const movedNow = db
    .prepare('SELECT COUNT(*) n FROM knowledge WHERE knowledge_id IN (?,?,?) AND parent_id IS NULL AND deleted_at IS NULL')
    .get(b1, b2, b3).n
  assert(
    movedNow === acctDel.body?.reparented_children?.length,
    '7-2 回报的上提个数 == 库里实际变成顶层的行数（账目平衡，3 个子节点）',
    { reported: acctDel.body?.reparented_children?.length, actual: movedNow },
  )

  // =========================================================================
  console.log('\n[R62-API] §9 收尾：本次造的数据全部软删干净')
  // =========================================================================
  // 本脚本跑在真库**副本**上（结束时整份副本删除），所以真库天然不受污染；
  // 这里仍然显式软删一遍，是为了让「脚本不给库留脏数据」这件事本身也被断言到——
  // 万一将来有人把 dbPath 改成真库，这一步就是最后一道防线。
  const mine = [root, mid, leaf1, leaf2, peer1, peer2, a, b1, b2, b3, lonely]
  for (const id of mine) await send('DELETE', `/api/knowledge/${id}`)
  const stillLive = mine.filter((id) => rawRow(id)?.deleted_at === null)
  assert(stillLive.length === 0, '9-1 被试节点全部已软删（无残留活节点）', stillLive)
  assert(
    (await get('/api/knowledge')).status === 200,
    '9-2 清理后库仍可正常响应（收尾过程没把库弄坏）',
  )
  // 结构性断言：活节点数不能比开跑前**多**（我们的创建必然被删除抵消）
  assert(liveCount() <= before.live, '9-3 跑完后活节点数不超过开跑前（相对差值口径，不硬编码全局数字）', {
    before: before.live,
    now: liveCount(),
  })
} finally {
  await close()
  try {
    rmSync(dst, { force: true })
    for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true })
  } catch {
    /* Windows 句柄延迟，无害 */
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
