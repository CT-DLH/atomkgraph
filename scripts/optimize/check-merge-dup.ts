// 计划体检：`--save-plan` 出来的知识点计划里，还有多少「库里已经有」的新建？
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/check-merge-dup.ts scripts/output/xx/plan.json [--db 路径]
//
// 为什么单列一个脚本：合并策略的目标是「能合进现有节点就合，只补库里没有的」，
// 光看 counts（新建/更新/冲突）看不出这件事——语义命中多了也可能是认领错节点。
// 硬指标只有一条：**计划里每条 create，库里同一子树是否已有同名节点**。
// 第 3 章 v4 的验收就是靠它把「时隙 ALOHA / CSMA/CD / 以太网MAC退避」三条抓出来的（见 docs/15 §34.6）。

import { readFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { mergeKey, type MergePlan } from '../../packages/core/src/ingest/knowledge-merge.js'

const args = process.argv.slice(2)
const planPath = args.find((a) => !a.startsWith('--'))
if (!planPath) {
  console.error('用法：check-merge-dup.ts <plan.json> [--db <sqlite 路径>]')
  process.exit(2)
}
const dbIdx = args.indexOf('--db')
const dbPath = dbIdx >= 0 ? args[dbIdx + 1] : process.env.AKG_DB ?? 'apps/server/data/atomkgraph.db'

const raw = JSON.parse(readFileSync(planPath, 'utf8')) as { parent_id: string; knowledge: MergePlan }
const plan = raw.knowledge ?? (raw as unknown as MergePlan)
const rootId = raw.parent_id
const db = openDatabase(dbPath!)
const svc = new KnowledgeService(db)

const root = svc.get(rootId)
if (!root) {
  console.error(`挂载点不存在：${rootId}`)
  process.exit(2)
}
console.log(`挂载点：${root.title}（${rootId}）  计划：${planPath}`)

// 全章标题索引（不含挂载点自己）
const byKey = new Map<string, string[]>()
const ids = svc.descendantIds(rootId)
for (const id of ids) {
  const k = svc.get(id)
  if (!k || k.deleted_at) continue
  const key = mergeKey(k.title)
  const list = byKey.get(key)
  if (list) list.push(`${k.title}（${id}）`)
  else byKey.set(key, [`${k.title}（${id}）`])
}
console.log(`库里节点：${ids.length} 个`)

const creates = plan.items.filter((i) => i.action === 'create')
let dup = 0
for (const it of creates) {
  const hits = byKey.get(mergeKey(it.title))
  if (!hits) continue
  dup++
  console.log(`  ✗ [create] ${it.path}\n      库里已有：${hits.join(' | ')}`)
}
// 第二项硬指标：**父指向错位**。
// 第 3 章 v4 第一次落库就是栽在这上面：节容器认领了库里一个不同名的叶子，
// `walk` 直接把整棵子树挂进那个叶子，长出「汉明距离与检错纠错能力 / 纠错编码 / 差错编码基本原理」。
//
// 判据要精确，否则会把正常的「认领后改挂」全算成错位：
// 父节点在计划里是 **create**（本次新建），子节点却挂到了一个**真实 kn_ id** 上
// —— 说明那个新父在递归时被某个 hit 顶掉了，子树挂进了别人的节点。
// 父是 update/conflict（认领了库里节点）时，子挂真实 id 本来就是对的。
const byPath = new Map(plan.items.map((i) => [i.path, i]))
let skew = 0
for (const it of plan.items) {
  if (!it.parent_id || it.parent_id.startsWith('__new__')) continue
  // `part_of`（理由里带「语义对回」）本来就是「挂进库里那个节点」，path 只是新材料里的位置
  if (String(it.reason ?? '').includes('语义对回')) continue
  const parentPath = String(it.path ?? '').split(' / ').slice(0, -1).join(' / ')
  const pItem = byPath.get(parentPath)
  if (!pItem || pItem.action !== 'create') continue
  const p = svc.get(it.parent_id)
  skew++
  console.log(
    `  ✗ [错位] ${it.path}\n      父「${pItem.title}」是新建，子却挂到库里的「${p?.title ?? it.parent_id}」（${it.parent_id}）`,
  )
}

console.log(
  `\n知识点：${creates.length} 新建 / ${plan.counts.update} 更新 / ${plan.counts.conflict} 冲突；真重复 ${dup} 条；父指向错位 ${skew} 条`,
)
closeDatabase()
// 有重复/错位就退出码 1，方便挂在流水线里
if (dup > 0 || skew > 0) process.exit(1)
