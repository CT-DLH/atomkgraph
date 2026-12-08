import { openDatabase } from '../../packages/core/src/db/connection.js'
const db = openDatabase('apps/server/data/atomkgraph.db')
const ids = ['kn_9de575c880b74346','kn_e20125a10efc461f','kn_8a1a9b0330194078','kn_b40fdb4a08c24c46','kn_480d1f804e8e4f59']
for (const id of ids) {
  const n = db.prepare('select k.knowledge_id,k.title,k.parent_id,length(k.content) len,(select title from knowledge p where p.knowledge_id=k.parent_id) ptitle,(select count(*) from knowledge c where c.parent_id=k.knowledge_id) cc from knowledge k where knowledge_id=?').get(id) as any
  if (!n) { console.log(id, '不存在'); continue }
  console.log(`${n.knowledge_id} 「${n.title}」 len=${n.len} 父=${n.ptitle ?? '(根)'} 子=${n.cc}`)
  const path: string[] = []
  let cur: any = n
  while (cur) { path.unshift(cur.title); cur = db.prepare('select title,parent_id from knowledge where knowledge_id=?').get(cur.parent_id) }
  console.log('   路径:', path.join(' / '))
}
// 子树规模
const count = (id: string): number => {
  let n = 1
  const kids = db.prepare('select knowledge_id from knowledge where parent_id=?').all(id) as any[]
  for (const k of kids) n += count(k.knowledge_id)
  return n
}
console.log('挂载点子树规模', count('kn_480d1f804e8e4f59'))
