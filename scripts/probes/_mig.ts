import { openDatabase } from '../../packages/core/src/db/connection.js'
const db = openDatabase('apps/server/data/atomkgraph.db')
const g = (sql: string) => { try { return db.prepare(sql).all() } catch (e) { return [{ err: (e as Error).message }] } }
console.log('schema_version:', g("select value from meta where key='schema_version'"))
console.log('有骨架的题:', g("select count(*) c from question where content_skeleton <> ''"))
console.log('有效题:', g('select count(*) c from question where deleted_at is null'))
console.log('骨架去重后组数:', g("select count(distinct content_skeleton) c from question where deleted_at is null and content_skeleton <> ''"))
console.log('\n同一骨架下有多个题的组（重复/变式候选）:')
for (const r of g("select content_skeleton sk, count(*) n, group_concat(substr(content,1,28),' ||| ') cs from question where deleted_at is null and content_skeleton<>'' group by content_skeleton having n>1 order by n desc limit 3") as any[]) {
  console.log(`  n=${r.n}: ${r.cs}`)
}
db.close()
