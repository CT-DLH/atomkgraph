// 把「新材料的分节容器」手工绑到库里同层级的容器上。
//
// 为什么需要人工这一步：新材料是考纲式划分（3.1–3.9），库里是专题式划分，
// 两套结构重叠但不重合。语义层偶尔能把 `局域网` 认成 `局域网技术`，下一轮又判 none——
// 结果库里并存两套入口。这一步是**确定性**的：名单写死、目标 id 写死，改完可审阅。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/bind-containers.ts <plan.json> <out.json>
//
// 只改三处：把 create 改成 update（认领库里容器），并把**直接子节点**的占位父键换成真实 id。
// 孙节点不用动——它们的父是子节点的占位键，apply 时会解析成真实 id。

import { readFileSync, writeFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'

const [, , inPath, outPath] = process.argv
if (!inPath || !outPath) {
  console.error('用法：bind-containers.ts <plan.json> <out.json>')
  process.exit(2)
}

/** 新节标题 → 库里要认领的容器 id（都是 `数据链路层` 的直接子节点） */
const BINDS: Array<{ title: string; target: string }> = [
  { title: '差错控制', target: 'kn_cbcc7d859af34869' }, // → 差错检测与纠正
  { title: '流量控制与可靠传输机制', target: 'kn_868b0074d85f4851' }, // → 可靠数据传输
  { title: '局域网', target: 'kn_807a5b99f9d6421e' }, // → 局域网技术
]

const plan = JSON.parse(readFileSync(inPath, 'utf8')) as {
  knowledge: {
    items: Array<Record<string, unknown>>
    ops: Array<{ action: string; item: Record<string, unknown> }>
    counts: Record<string, number>
  }
}
const db = openDatabase(process.env.AKG_DB ?? 'apps/server/data/atomkgraph.db')
const lenOf = (id: string): number => {
  const row = db.prepare(`select length(coalesce(content,'')) n from knowledge where knowledge_id=?`).get(id) as
    | { n: number }
    | undefined
  return row?.n ?? 0
}

let changed = 0
for (const b of BINDS) {
  const item = plan.knowledge.items.find((i) => i.action === 'create' && i.title === b.title)
  if (!item) {
    console.warn(`⚠ 计划里没有「${b.title}」这一条 create，跳过`)
    continue
  }
  const oldPath = String(item.path)
  item.action = 'update'
  item.knowledge_id = b.target
  item.old_chars = lenOf(b.target)
  item.keep_content = true
  item.reason = `手工绑定：新材料这一节与库里同层级的容器是同一块内容，合并进去（不另建一套）`

  // ops 里是 JSON 的另一个副本，必须同步改，否则 apply 仍按 create 建新节点
  const op = plan.knowledge.ops.find((o) => String(o.item.path) === oldPath)
  if (op) {
    op.action = 'update'
    op.item.action = 'update'
    op.item.knowledge_id = b.target
    op.item.old_chars = item.old_chars
    op.item.keep_content = true
    op.item.reason = item.reason
  } else {
    console.warn(`⚠ ops 里找不到 ${oldPath}，落库时会按 create 处理`)
  }

  // 直接子节点：占位父键 → 真实 id（孙节点不动，它们挂在子节点的占位键上）
  //
  // `items` 与 `ops[].item` 是 JSON 里**两份独立的对象**，两边都要改：
  // 只改 items 时，apply 遍历 ops 会发现「父占位键没有对应的创建操作」，
  // 把整棵子树当成「父节点未写入」逐条跳过（实测 39 条）。
  const holder = `__new__${oldPath}`
  let kids = 0
  for (const it of plan.knowledge.items) {
    if (it.parent_id === holder) {
      it.parent_id = b.target
      kids++
    }
  }
  for (const o of plan.knowledge.ops) {
    if (o.item.parent_id === holder) o.item.parent_id = b.target
  }
  console.log(`绑定「${b.title}」→ ${b.target}（${item.old_chars} 字），直接子节点 ${kids} 个改挂`)
  changed++
}

const c = plan.knowledge.counts as { create?: number; update?: number }
if (changed > 0 && typeof c.create === 'number' && typeof c.update === 'number') {
  c.create -= changed
  c.update += changed
}
writeFileSync(outPath, JSON.stringify(plan))
console.log(`\n已写出 ${outPath}（create ${c.create} / update ${c.update}）`)
closeDatabase()
