import Database from 'better-sqlite3'
const src = 'apps/server/data/atomkgraph.db'
const out = process.argv[2]
const db = new Database(src, { readonly: true })
db.exec(`VACUUM INTO '${out}'`)
db.close()
console.log('backup ->', out)
