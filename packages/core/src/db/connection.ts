// 数据库连接与初始化（better-sqlite3）
// 架构原则：SQLite 只有 server 一个写入进程；本模块只负责打开/初始化，不做业务规则。

import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js'
import {
  normalizeQuestionFields,
  questionFingerprint,
  questionSkeleton,
  SKELETON_RULE_VERSION,
} from '../question-normalize.js'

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
  // 写锁竞争时**等待**而不是立刻抛 SQLITE_BUSY。
  // 默认 busy_timeout 是 0：并发写（例如一次建 9 条关系的批量/并行请求）会
  // 随机失败几条，且失败与否取决于调度时机，极难复现和规避。
  // WAL 只解决「读不阻塞写」，写-写冲突仍要靠这个超时排队。
  db.pragma('busy_timeout = 5000')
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
  // v10：R19 题目「概述 + 一题多解」——summary 为 AI 生成的一句话考点概述；
  // analyses 为多解析块 JSON 数组。存量数据默认空串 / 空数组，前端自动回退旧行为。
  addColumn('question', 'summary', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'analyses', "TEXT NOT NULL DEFAULT '[]'")
  // v11：R20 题目来源说明。question_attempt（作答历史）表由 SCHEMA_SQL 建立，无需列迁移。
  addColumn('question', 'source_detail', "TEXT NOT NULL DEFAULT ''")
  // v12：R22 难度系数语义变更（1-5 等级 → 0-1 得分期望比例）——纯数据换算，无新列
  migrateDifficultyToRate(db)
  // v13：R22-4 question_revision 表由 SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS 建立，无需列迁移
  // v14：R23 题目字段归一（题型别名收敛 + 历史题的内嵌选项搬进 options）
  migrateQuestionFields(db)
  // v15：R27 题目 content_hash 口径变更——从「仅题干」升级为「整题指纹」（题干+选项+答案）。
  // 必须在 v14 之后跑：字段先归一，指纹才稳定（否则选项前缀会污染指纹）。
  migrateQuestionFingerprint(db)
  // v15：R24 知识点参考文献。纯新增列，存量全默认 '[]'（= 无参考文献），
  // 无需数据搬运——所以这里只需要 addColumn，没有配套的 migrate* 函数。
  // 列名叫 `refs` 而不是 `references`：后者是 SQL 保留字，裸写会 syntax error（见 schema.ts）。
  addColumn('knowledge', 'refs', "TEXT NOT NULL DEFAULT '[]'")
  // v17：R29 一题多问——各小问存 JSON 数组。**纯新增列，存量全空数组**，无数据搬运，
  // 所以只需要 addColumn（与 v10 加 analyses 是同一个套路）。前端遇到空数组自动回退旧行为。
  addColumn('question', 'sub_questions', "TEXT NOT NULL DEFAULT '[]'")
  // v18：导入批次号（docs/15 §7.3）。纯新增列，存量全空串（= 非批量导入），
  // 无数据搬运——与 v10 加 analyses 是同一个套路。
  //
  // 索引**必须在这里建**，不能写进 SCHEMA_SQL：SCHEMA_SQL 在 migrate() 之前执行，
  // 而老库的 question 表此时还没有这一列（CREATE TABLE IF NOT EXISTS 不会改已存在的表），
  // 建索引会抛 "no such column: import_batch"，整个 openDatabase 失败 → server 起不来。
  // 新库也走这里（migrate 对新老库都跑），所以不需要在 SCHEMA_SQL 里再写一份。
  addColumn('question', 'import_batch', "TEXT NOT NULL DEFAULT ''")
  db.exec('CREATE INDEX IF NOT EXISTS idx_question_batch ON question(import_batch)')
  // v19：R39 题目查重——题干骨架（数字抹成 § 后归一）用于召回候选，variant_of 记录变式来源。
  // 索引同样必须在 addColumn 之后建，理由同 import_batch（老库此时还没有这一列）。
  addColumn('question', 'content_skeleton', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'variant_of', "TEXT NOT NULL DEFAULT ''")
  db.exec('CREATE INDEX IF NOT EXISTS idx_question_skeleton ON question(content_skeleton)')
  migrateQuestionSkeleton(db)
  // v20：R40 模型挂载——question_knowledge 记一条边的把握（0-1）。
  // 纯新增列，存量全 1.0（手工/向量关联都没必要区分强弱），无数据搬运。
  addColumn('question_knowledge', 'confidence', 'REAL NOT NULL DEFAULT 1.0')
  // v21：R41 一题多问的分值——母题满分全库默认为 0（= 未声明，各小问按 1 分等权）。
  // 纯新增列、无数据搬运，与 v10 加 analyses / v17 加 sub_questions 是同一个套路。
  addColumn('question', 'full_score', 'REAL NOT NULL DEFAULT 0')
  // v23：R53 交互可视化——知识点详情页正文下方的「可执行 HTML」块，存 JSON 数组。
  // **纯新增列，存量全空数组**（= 无可视化），无数据搬运，与 v10 加 analyses / v17 加
  // sub_questions 是同一个套路；前端遇到空数组整块不渲染。
  // 列名用短名 `viz`（同 refs 的约定），既有列名里 `visualizations` 又长又没必要。
  addColumn('knowledge', 'viz', "TEXT NOT NULL DEFAULT '[]'")
  // v24：R61 卷归属。paper / paper_part 两张表由 SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS
  // 建立（新表对老库安全），但 question 的四列必须在这里补——CREATE TABLE IF NOT EXISTS
  // 不会改已存在的表。
  //
  // 四列都**纯新增、无数据搬运**：存量题的 paper_id 全空 = 散题池，正是想要的行为
  // （卷只在录入时设置，不从 source_detail 反解）。
  //
  // 索引必须在 addColumn **之后**建，理由同 idx_question_batch：
  // 写进 SCHEMA_SQL 会让老库 openDatabase 直接抛 "no such column: paper_id"（R31 事故）。
  addColumn('question', 'paper_id', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'paper_part_id', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'paper_no', "TEXT NOT NULL DEFAULT ''")
  addColumn('question', 'paper_order', 'INTEGER NOT NULL DEFAULT 0')
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_question_paper ON question(paper_id, paper_part_id, paper_order)',
  )
  // v25：评论区支持「用户发帖 + AI 回复」。parent_id 顶层为 NULL；
  // author 存量数据默认 'ai'（现有评论全部由 AI 挑刺生成，默认值即正确，无需数据搬运）。
  //
  // 两列都**纯新增**：parent_id 走可空列（NULL = 顶层帖子，不写默认值），
  // author 走 NOT NULL DEFAULT 'ai'——老库补列时 SQLite 会为已有行填上该默认值，
  // 于是存量评论自动就是 'ai'，与它们的真实来源一致（与 v9 的 is_orphan 同一个套路）。
  // 不额外建索引：comment 表按 target 已有 idx_comment_target，单帖回复量极小，
  // 按 parent_id 过滤走主表扫描即可（避免把「加两列」扩成改索引）。
  addColumn('comment', 'parent_id', 'TEXT')
  addColumn('comment', 'author', "TEXT NOT NULL DEFAULT 'ai'")
  // v25：题目手动掌握度标记（不熟 / 不会）。**纯新增列**，存量全空串（= 未标记），
  // 无数据搬运，与 v10 加 analyses / v24 加 paper_id 是同一个套路。
  // 索引必须在 addColumn **之后**建（理由同 idx_question_batch：SCHEMA_SQL 先跑，
  // 老库此时还没有这一列，写进 SCHEMA_SQL 会让 openDatabase 直接抛 "no such column"）。
  addColumn('question', 'mastery_flag', "TEXT NOT NULL DEFAULT ''")
  db.exec('CREATE INDEX IF NOT EXISTS idx_question_mastery ON question(mastery_flag)')
}

/**
 * v19 迁移：为存量题目回填题干骨架，并在**骨架规则改版**时重算全库。
 *
 * 幂等靠两条判据：
 *   ① 空骨架（老库刚加列）；
 *   ② `meta.skeleton_rule_version` 与代码里的 `SKELETON_RULE_VERSION` 不一致 → 全量重算。
 * 只靠 ① 会在改规则后失效：老值还在列里、非空，回填判据根本看不见它，
 * 于是「库里一半题是新规则、一半是旧规则」，召回时静默漏掉老题（实测 #1/#9 就这么漏的）。
 *
 * 为什么不放在 SCHEMA_SQL 里做「默认值即骨架」：骨架是 content 的函数，
 * 不是常量，SQLite 的 DEFAULT 只能是字面量。
 */
function migrateQuestionSkeleton(db: DB): void {
  const stored = (
    db.prepare('SELECT value FROM meta WHERE key = ?').get('skeleton_rule_version') as
      | { value: string }
      | undefined
  )?.value
  const ruleChanged = stored !== String(SKELETON_RULE_VERSION)
  const rows = db
    .prepare(
      ruleChanged
        ? 'SELECT question_id, content FROM question'
        : "SELECT question_id, content FROM question WHERE content_skeleton = ''",
    )
    .all() as Array<{ question_id: string; content: string }>
  if (rows.length === 0) {
    if (ruleChanged) setMeta(db, 'skeleton_rule_version', String(SKELETON_RULE_VERSION))
    return
  }
  const upd = db.prepare('UPDATE question SET content_skeleton = ? WHERE question_id = ?')
  db.transaction(() => {
    for (const r of rows) upd.run(questionSkeleton(r.content ?? ''), r.question_id)
    setMeta(db, 'skeleton_rule_version', String(SKELETON_RULE_VERSION))
  })()
}

function setMeta(db: DB, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

/**
 * v12 迁移：难度系数从「1-5 等级」改为「0-1 的得分期望比例」。
 *
 * 换算 `rate = 1 - (level - 1) * 0.2`：老 1（最易）→ 1.0，老 5（最难）→ 0.2，
 * 保持「难的老题仍然更难」的序关系，且与迁移前的权重区间大致对齐
 * （老权重 1-5 ≈ 新 difficultyWeight 1-4.2）。
 *
 * **幂等靠取值域，不靠 schema_version**：新值恒 ≤ 1，
 * 所以「只改 difficulty > 1 的行」跑多少次结果都一样。
 * 这样既完成迁移，又顺带把手工改库/历史脏值收敛回合法区间。
 */
function migrateDifficultyToRate(db: DB): void {
  for (const table of ['knowledge', 'question']) {
    const dirty = db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE difficulty > 1`)
      .get() as { n: number }
    if (dirty.n === 0) continue
    db.prepare(
      `UPDATE ${table}
          SET difficulty = CASE WHEN difficulty > 5 THEN 0.2
                                ELSE ROUND(1.0 - (difficulty - 1) * 0.2, 2) END
        WHERE difficulty > 1`,
    ).run()
  }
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

/**
 * v14 迁移：题目字段归一（R23）。
 *
 * 两件事，都是**幂等**的：
 * ① **题型别名收敛**——库里真实存在 `choice` / `single_choice` / `essay` / `fill_blank` /
 *    `calculation` / `matching` / `proof` 等 8 种写法，而 `QuestionType` 只有 4 个合法值。
 *    读侧（前端 `normalizeType`）本来就在做同样的映射，所以收敛后**行为完全一致**，
 *    只是数据不再脏。幂等靠 `WHERE ... NOT IN (合法集合)`：跑第二次没有行满足条件。
 * ② **题干 / 选项归一**——实测两类脏数据：
 *    · 20 道题的选项全赖在 `content` 里、`options` 空着；
 *    · 22 道题 `options` 有值，但题干里**又抄了一份**，且 `options` 每项还带 `A.` 前缀。
 *    两者都交给**与写入路径同一个** `normalizeQuestionFields`，顺带重算 `content_hash`。
 *    幂等靠幂等性本身：归一再归一结果不变，所以第二次跑 `norm === 现状` 直接跳过。
 *
 *    注意两个作用域不同：
 *    · **剥 `options` 前缀**对**所有题型**都要做——匹配题之类也有「选项池」，同样会带前缀；
 *    · **从题干搬选项**只对选择题（`single`/`multiple`/`judge`）做，
 *      否则简答题正文里「见 A. 节」这种编号会被搬走。
 *
 * 迁移会**改写正文**（搬走题干里的选项行），所以剥离逻辑刻意保守：
 * 必须从 A 起严格连续、至少 2 个、中途不能出现别的标号行；
 * 若 `options` 已有值，还必须与「从题干剥离出来的」**逐项一致**才敢删题干里的那份。
 * 任何一条不满足就原样不动。
 */
function migrateQuestionFields(db: DB): void {
  db.prepare(
    `UPDATE question
        SET type = CASE
              WHEN LOWER(TRIM(type)) IN ('judge','tf','true_false','truefalse','judgement','judgment','boolean') THEN 'judge'
              WHEN LOWER(TRIM(type)) IN ('single','choice','single_choice','singlechoice','radio','select') THEN 'single'
              WHEN LOWER(TRIM(type)) IN ('multiple','multi','multi_choice','multichoice','checkbox','select_multiple') THEN 'multiple'
              ELSE 'short'
            END
      WHERE LOWER(TRIM(type)) NOT IN ('judge','single','multiple','short')`,
  ).run()

  // 全表都要过一遍：`options` 里带 `A.` 前缀是**任何题型**都脏（匹配题也有选项池），
  // 但「把题干里的选项搬进 options」只对选择题做（见下面的 extractInline）。
  const rows = db
    .prepare('SELECT question_id, type, content, options, answer FROM question WHERE deleted_at IS NULL')
    .all() as Array<{
    question_id: string
    type: string
    content: string
    options: string
    answer: string
  }>
  if (rows.length === 0) return
  const upd = db.prepare(
    'UPDATE question SET content = ?, options = ?, content_hash = ? WHERE question_id = ?',
  )
  const run = db.transaction(() => {
    for (const r of rows) {
      const choiceLike = r.type === 'single' || r.type === 'multiple' || r.type === 'judge'
      const norm = normalizeQuestionFields(
        { type: r.type, content: r.content ?? '', options: r.options },
        { extractInline: choiceLike },
      )
      // ⚠️ 比较对象必须是**库里原始值**，不能是「再归一一次」的结果：
      // `normalizeOptions(r.options)` 会把 `A.` 前缀先剥掉，于是「库里带前缀」与
      // 「归一后不带前缀」被当成相等 → 直接跳过 → 前缀永远清不掉（踩过）。
      if (
        norm.content === (r.content ?? '') &&
        JSON.stringify(norm.options) === JSON.stringify(rawStrings(r.options))
      ) {
        continue
      }
      upd.run(
        norm.content,
        JSON.stringify(norm.options),
        questionFingerprint({
          content: norm.content,
          options: norm.options,
          answer: r.answer ?? '',
        }),
        r.question_id,
      )
    }
  })
  run()
}

/**
 * v15 迁移：题目 `content_hash` 从「仅题干」升级为「整题指纹」（题干 + 选项 + 答案）。
 *
 * 旧口径下「题干相同、选项/答案不同」的变体题指纹相同，会让查重把变体误判为重复。
 * 本迁移把存量题目的 hash 全部按新口径重算一遍。
 *
 * **幂等靠自比**：新指纹由当前字段算出，第二次跑 `fingerprint === 现状` 直接跳过。
 * 必须在 `migrateQuestionFields` 之后跑——字段先归一，指纹才稳定。
 */
function migrateQuestionFingerprint(db: DB): void {
  const rows = db
    .prepare(
      'SELECT question_id, content, options, answer, content_hash FROM question WHERE deleted_at IS NULL',
    )
    .all() as Array<{
    question_id: string
    content: string
    options: string
    answer: string
    content_hash: string
  }>
  if (rows.length === 0) return
  const upd = db.prepare('UPDATE question SET content_hash = ? WHERE question_id = ?')
  const run = db.transaction(() => {
    for (const r of rows) {
      const next = questionFingerprint({
        content: r.content ?? '',
        options: rawStrings(r.options),
        answer: r.answer ?? '',
      })
      if (next === r.content_hash) continue
      upd.run(next, r.question_id)
    }
  })
  run()
}

/** 只 JSON.parse 成字符串数组，**不做任何归一**（用于与归一结果比对）。 */
function rawStrings(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json || '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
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
