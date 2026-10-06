// 数据库连接与初始化（better-sqlite3）
// 架构原则：SQLite 只有 server 一个写入进程；本模块只负责打开/初始化，不做业务规则。

import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js'

/** sqlite-vec 扩展是否成功加载（向量检索可用性）。 */
export let vecAvailable = false

export type DB = Database.Database

let instance: DB | null = null

/** 打开（或创建）数据库文件并执行幂等建表。path 为 ':memory:' 时用于测试。 */
export function openDatabase(path: string): DB {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true })
  }
  const db = new Database(path)
  // WAL 提升并发读性能；外键约束默认关闭，需显式开启
  if (path !== ':memory:') db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  // 加载 sqlite-vec 向量检索扩展（失败时降级：向量功能不可用，其余照常）
  try {
    sqliteVec.load(db)
    vecAvailable = true
  } catch (e) {
    vecAvailable = false
    console.warn('[db] sqlite-vec 加载失败，向量检索不可用:', (e as Error).message)
  }
  db.exec(SCHEMA_SQL)
  migrate(db)
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run('schema_version', String(SCHEMA_VERSION))
  return db
}

/** 幂等列迁移：为老库补新列（CREATE TABLE IF NOT EXISTS 不会改已存在的表）。 */
function migrate(db: DB): void {
  const hasColumn = (table: string, col: string): boolean => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    return rows.some((r) => r.name === col)
  }
  const addColumn = (table: string, col: string, decl: string): void => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`)
  }
  // v3：question 加 diagnosis_hint / pitfall
  addColumn('question', 'diagnosis_hint', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'pitfall', "TEXT NOT NULL DEFAULT ''")
  // v4：question 加 options（选择题选项）
  addColumn('question', 'options', "TEXT NOT NULL DEFAULT '[]'")
  // v5：question_knowledge 关联表（R6）——从旧 relate_knowledge_ids JSON 幂等迁移
  migrateQuestionKnowledge(db)
  // v6：draft 缓存区表由 SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS 建立，无需列迁移
  // v7：R5 阅读统计列（read_count 起始全 0，last_read_at 为 NULL = 从未阅读）
  addColumn('knowledge', 'read_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumn('knowledge', 'last_read_at', 'TEXT')
  addColumn('knowledge', 'read_duration_sec', 'INTEGER NOT NULL DEFAULT 0')
  // v8：comment 评论区表（R4）由 SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS 建立，无需列迁移
  // v9：R10 孤立知识点标记——区分「parent_id 为空但它是顶层根」与「未归档的孤立点」。
  // 存量数据默认 0：已有的 parent_id IS NULL 节点都按正式顶层根对待，不误判为孤立。
  addColumn('knowledge', 'is_orphan', 'INTEGER NOT NULL DEFAULT 0')
}

/**
 * v5 迁移：把 question.relate_knowledge_ids（JSON 数组）填充到 question_knowledge 关联表。
 * 幂等：仅当关联表为空时执行一次性回填（旧字段保留兜底，代码从此改读关联表）。
 * 只回填指向仍存在知识点的关联，避免悬空外键。
 */
function migrateQuestionKnowledge(db: DB): void {
  const cnt = db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }
  if (cnt.n > 0) return
  const rows = db
    .prepare("SELECT question_id, relate_knowledge_ids, source, create_time FROM question WHERE deleted_at IS NULL")
    .all() as Array<{ question_id: string; relate_knowledge_ids: string; source: string; create_time: string }>
  if (rows.length === 0) return
  const exists = db.prepare('SELECT 1 FROM knowledge WHERE knowledge_id = ? AND deleted_at IS NULL')
  const ins = db.prepare(
    'INSERT OR IGNORE INTO question_knowledge (question_id, knowledge_id, source, create_time) VALUES (?, ?, ?, ?)',
  )
  const run = db.transaction(() => {
    for (const r of rows) {
      let ids: string[] = []
      try {
        const parsed = JSON.parse(r.relate_knowledge_ids || '[]')
        if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === 'string')
      } catch {
        ids = []
      }
      for (const kid of ids) {
        if (exists.get(kid)) ins.run(r.question_id, kid, r.source || 'manual', r.create_time)
      }
    }
  })
  run()
}

/** 进程级单例，供 server / MCP 薄客户端共享同一连接。 */
export function getDatabase(path?: string): DB {
  if (!instance) {
    if (!path) throw new Error('数据库尚未初始化，请先调用 openDatabase(path)')
    instance = openDatabase(path)
  }
  return instance
}

export function closeDatabase(): void {
  if (instance) {
    instance.close()
    instance = null
  }
}
