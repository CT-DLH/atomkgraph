import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'

const db = new Database(':memory:')
try {
  sqliteVec.load(db)
  const v = db.prepare('select vec_version() as v').get()
  console.log('sqlite-vec loaded OK, version:', v.v)
  // 建一个向量表测相似检索
  db.exec('create virtual table vt using vec0(embedding float[3])')
  const ins = db.prepare('insert into vt(rowid, embedding) values (?, ?)')
  ins.run(1, JSON.stringify([1,0,0]))
  ins.run(2, JSON.stringify([0,1,0]))
  ins.run(3, JSON.stringify([0.9,0.1,0]))
  const rows = db.prepare('select rowid, distance from vt where embedding match ? order by distance limit 2').all(JSON.stringify([1,0,0]))
  console.log('检索结果:', JSON.stringify(rows))
} catch (e) {
  console.error('加载失败:', e.message)
  process.exit(1)
}
