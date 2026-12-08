// 一次性：确认归卷前的备份可用（integrity + 基准计数），并打印目标范围现状。
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/_chk-backup.ts
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionQueryService } from '../../packages/core/src/services/question-query-service.js'

const b = join(process.cwd(), 'apps/server/data/backup-before-fold-ca-20261106-112239.db')
const t = join(tmpdir(), 'akg-chk.db')
copyFileSync(b, t)
if (existsSync(b + '-wal')) copyFileSync(b + '-wal', t + '-wal')
const db = openDatabase(t)

const one = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Record<string, number>
console.log('integrity  :', Object.values(one('PRAGMA integrity_check'))[0])
console.log('活题总数   :', one('SELECT COUNT(*) AS n FROM question WHERE deleted_at IS NULL').n)
console.log('卷数       :', one('SELECT COUNT(*) AS n FROM paper').n)
console.log('已归卷题数 :', one("SELECT COUNT(*) AS n FROM question WHERE paper_id <> '' AND deleted_at IS NULL").n)

const svc = new QuestionQueryService(db)
const CA = 'kn_7d93add59c994918'
const r = svc.query({ scope: { kind: 'knowledge', id: CA }, limit: 200 })
console.log(`计算机体系结构子树：${r.scope.total} 题，其中已归卷 ${r.items.filter((i) => i.paper_id).length} 题`)
console.log('题号前 5   :', r.items.slice(0, 5).map((i) => i.question_id).join(' '))
db.close()
