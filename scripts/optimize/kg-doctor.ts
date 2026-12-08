// 知识点体检 CLI（只读）。
//
//   kg-doctor [--db <path>] [--json] [--all]
//
// 默认只打印「确定重复 / 疑似重复 / 坏节点 / 空叶子」，--all 把同名但内容不同的
// 也列出来（每章小结、两种模型各自的应用层这类合法同名）。

import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { scanDoctor, type DoctorNode, type DuplicateGroup } from '../../packages/core/src/ingest/kg-doctor.js'

const argv = process.argv.slice(2)
function flag(name: string): boolean {
  return argv.includes(`--${name}`)
}
function opt(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

const dbPath = opt('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db')
const db = openDatabase(dbPath)
const rep = scanDoctor(db)

if (flag('json')) {
  console.log(JSON.stringify(rep, null, 2))
  db.close()
  process.exit(0)
}

function short(n: DoctorNode): string {
  return `[${n.contentLength}字${n.editCount ? ` 编辑${n.editCount}` : ''}] ${n.knowledge_id}`
}
function where(n: DoctorNode): string {
  return n.path.slice(0, -1).join(' / ') || '（根级）'
}

console.log(`知识库：${dbPath}`)
console.log(`知识点 ${rep.counts.nodes} 个\n`)

const groups = flag('all') ? rep.duplicateGroups : rep.duplicateGroups.filter((g) => g.level !== 'info')
const label: Record<DuplicateGroup['level'], string> = {
  actionable: '同父同名（必须处理：相似度高→合并，低→改名）',
  nested: '父子同名（分组层和它的子节点同名，两层留一层）',
  suspicious: '跨父同名且正文重合（疑似重复）',
  info: '跨父同名、正文不同（多为合法同名）',
}
if (groups.length === 0) {
  console.log('· 同名节点：没有需要处理的')
} else {
  let last: DuplicateGroup['level'] | null = null
  for (const g of groups) {
    if (g.level !== last) {
      console.log(`· ${label[g.level]}`)
      last = g.level
    }
    console.log(`  「${g.key}」相似度 ${g.similarity}${g.level === 'actionable' ? (g.similarity >= 0.6 ? ' → 建议合并' : ' → 建议改名/确认是否拆分') : ''}`)
    for (const n of g.nodes) console.log(`    ${short(n)}  @ ${where(n)}`)
  }
}

if (rep.nearDuplicates.length > 0) {
  console.log(`\n· 标题不同但正文高度重合（≥0.6）`)
  for (const p of rep.nearDuplicates) {
    console.log(`  ${p.similarity}  「${p.a.title}」 vs 「${p.b.title}」`)
    console.log(`    ${short(p.a)}  @ ${where(p.a)}`)
    console.log(`    ${short(p.b)}  @ ${where(p.b)}`)
  }
}

const reasonText = {
  'parent-deleted': '父节点已删除（面板看不见它）',
  'parent-missing': '父节点不存在',
  cycle: '父链成环',
}
if (rep.broken.length > 0) {
  console.log('\n· 坏节点')
  for (const b of rep.broken) console.log(`  ${reasonText[b.reason]}：${short(b)}  @ ${where(b)}`)
}

if (rep.emptyLeaves.length > 0) {
  console.log('\n· 空叶子（没有正文也没有子节点）')
  for (const n of rep.emptyLeaves) console.log(`  ${short(n)}  @ ${where(n)}`)
}

console.log(
  `\n汇总：同名/疑似 ${rep.counts.duplicateGroups} 组 · 正文重合 ${rep.counts.nearDuplicates} 对 · 坏节点 ${rep.counts.broken} 个 · 空叶子 ${rep.counts.emptyLeaves} 个`,
)
db.close()
