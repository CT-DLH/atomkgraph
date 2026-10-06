// AtomKGraph 数据层 Schema（依据计划书 5.1-5.7）
// 采用 better-sqlite3 原生 SQL 建表，保持零 ORM 心智负担、便于向量扩展。

export const SCHEMA_VERSION = 9

/** 全部建表 DDL，按依赖顺序排列；使用 IF NOT EXISTS 保证幂等。 */
export const SCHEMA_SQL = `
-- 5.3 标签实体（分层标签树）
CREATE TABLE IF NOT EXISTS tag (
  tag_id        TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  parent_tag_id TEXT REFERENCES tag(tag_id),
  description   TEXT NOT NULL DEFAULT '',
  sort_order    INTEGER NOT NULL DEFAULT 0,
  create_time   TEXT NOT NULL,
  update_time   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tag_parent ON tag(parent_tag_id);

-- 5.1 原子知识点实体（知识库）
CREATE TABLE IF NOT EXISTS knowledge (
  knowledge_id   TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  content        TEXT NOT NULL DEFAULT '',
  parent_id      TEXT REFERENCES knowledge(knowledge_id),
  tag_ids        TEXT NOT NULL DEFAULT '[]',   -- JSON 数组
  knowledge_type TEXT NOT NULL DEFAULT 'fact', -- mechanism/derivation/fact/argument/skill
  weight         REAL NOT NULL DEFAULT 1.0,
  difficulty     INTEGER NOT NULL DEFAULT 3,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  review_status  TEXT NOT NULL DEFAULT 'default', -- default/reviewed/rejected
  edit_count     INTEGER NOT NULL DEFAULT 0,
  content_hash   TEXT NOT NULL DEFAULT '',
  deleted_at     TEXT,
  pos_x          REAL NOT NULL DEFAULT 0,
  pos_y          REAL NOT NULL DEFAULT 0,
  pos_pinned     INTEGER NOT NULL DEFAULT 0,  -- 0/1 布尔
  -- R10 孤立标记：1 = 渐进式建树的「未归档」暂存点（parent_id 为空且尚未归位）
  -- 0 = 正式节点（parent_id 为空时表示它就是顶层根，如 数学 / 计算机）
  is_orphan      INTEGER NOT NULL DEFAULT 0,
  -- SM-2 遗忘曲线参数（掌握度的事实源）
  ease_factor    REAL NOT NULL DEFAULT 2.5,
  interval_days  INTEGER NOT NULL DEFAULT 0,
  last_review_at TEXT,
  repetitions    INTEGER NOT NULL DEFAULT 0,
  source         TEXT NOT NULL DEFAULT 'manual', -- dialog/import/manual/inferred
  -- R5 阅读统计：打开详情页计数（每小时冷却防刷）+ 累计停留秒数
  read_count        INTEGER NOT NULL DEFAULT 0,
  last_read_at      TEXT,
  read_duration_sec INTEGER NOT NULL DEFAULT 0,
  create_time    TEXT NOT NULL,
  update_time    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_parent ON knowledge(parent_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_hash   ON knowledge(content_hash);
CREATE INDEX IF NOT EXISTS idx_knowledge_deleted ON knowledge(deleted_at);

-- 5.2 习题实体（题库）
CREATE TABLE IF NOT EXISTS question (
  question_id         TEXT PRIMARY KEY,
  type                TEXT NOT NULL DEFAULT 'single', -- judge/single/multiple/short
  content             TEXT NOT NULL,
  options             TEXT NOT NULL DEFAULT '[]', -- 选择题选项 JSON 数组
  answer              TEXT NOT NULL DEFAULT '',
  analysis            TEXT NOT NULL DEFAULT '',
  difficulty          INTEGER NOT NULL DEFAULT 3,
  relate_knowledge_ids TEXT NOT NULL DEFAULT '[]', -- JSON 数组（多对多）
  diagnosis_hint      TEXT NOT NULL DEFAULT '', -- 错因预判（学生答错大概率是什么误区）
  pitfall             TEXT NOT NULL DEFAULT '', -- 易错点提醒
  review_status       TEXT NOT NULL DEFAULT 'default',
  content_hash        TEXT NOT NULL DEFAULT '',
  deleted_at          TEXT,
  source              TEXT NOT NULL DEFAULT 'manual', -- ai/manual
  create_time         TEXT NOT NULL,
  update_time         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_question_hash ON question(content_hash);

-- 题库-知识点多对多关联表（R6）：替代 relate_knowledge_ids JSON + LIKE 查询。
-- 旧字段保留兜底（一次性迁移后代码不再读），关联查询改走本表 JOIN。
CREATE TABLE IF NOT EXISTS question_knowledge (
  question_id  TEXT NOT NULL REFERENCES question(question_id),
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  source       TEXT NOT NULL DEFAULT 'manual', -- manual/vector（向量自动关联）
  create_time  TEXT NOT NULL,
  PRIMARY KEY (question_id, knowledge_id)
);
CREATE INDEX IF NOT EXISTS idx_qk_question  ON question_knowledge(question_id);
CREATE INDEX IF NOT EXISTS idx_qk_knowledge ON question_knowledge(knowledge_id);

-- 5.6 关联关系实体（relation）：网状图的多对多边
CREATE TABLE IF NOT EXISTS relation (
  relation_id   TEXT PRIMARY KEY,
  source_id     TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  target_id     TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  relation_type TEXT NOT NULL DEFAULT 'related', -- prerequisite/related/confusable
  weight        REAL NOT NULL DEFAULT 1.0,
  source        TEXT NOT NULL DEFAULT 'ai',      -- ai/manual
  review_status TEXT NOT NULL DEFAULT 'default',
  create_time   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relation_source ON relation(source_id);
CREATE INDEX IF NOT EXISTS idx_relation_target ON relation(target_id);

-- 5.4 学习记录实体（学习记录库）
CREATE TABLE IF NOT EXISTS learning_record (
  record_id  TEXT PRIMARY KEY,
  type       TEXT NOT NULL,            -- answer/study/ask/review
  target_id  TEXT NOT NULL,            -- 关联知识点或题目 id
  result     TEXT,                     -- 答题结果 / 评分等
  duration   INTEGER NOT NULL DEFAULT 0, -- 秒
  timestamp  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_record_target ON learning_record(target_id);
CREATE INDEX IF NOT EXISTS idx_record_type   ON learning_record(type);

-- 5.5 复习队列实体
CREATE TABLE IF NOT EXISTS review_queue (
  queue_id     TEXT PRIMARY KEY,
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  due_at       TEXT NOT NULL,
  priority     INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending/done/skipped
  create_time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_due ON review_queue(due_at, status);

-- 5.7 知识点版本历史实体
CREATE TABLE IF NOT EXISTS knowledge_revision (
  revision_id  TEXT PRIMARY KEY,
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  snapshot     TEXT NOT NULL,          -- JSON 快照
  change_note  TEXT NOT NULL DEFAULT '',
  create_time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revision_kid ON knowledge_revision(knowledge_id);

-- 复习历史轨迹（Phase 4 增强）：记录每次复习前后掌握度变化与发现的易错点
-- 参考 knowledge-graph-mcp 的 review_history；支持学习轨迹/掌握度曲线/错因分析
CREATE TABLE IF NOT EXISTS review_history (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_id          TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  reviewed_at           TEXT NOT NULL,
  quality               INTEGER,              -- SM-2 grade 0-5
  mastery_before        REAL,                 -- 复习前掌握度
  mastery_after         REAL,                 -- 复习后掌握度
  misconception_detected TEXT,                -- 本次暴露的易错点（可选）
  notes                 TEXT                  -- 备注（可选）
);
CREATE INDEX IF NOT EXISTS idx_revhist_kid  ON review_history(knowledge_id);
CREATE INDEX IF NOT EXISTS idx_revhist_date ON review_history(reviewed_at);

-- R1 缓存区（草稿区）：暂存从其他来源粘贴的原始材料，再由固定 AI 统一拆解入库。
-- 状态流转：active（活动，待处理/未处理）→ archived（已归档，可转回）。
-- 处理结果记录在 processed_at / result_* 字段，便于追溯「这条草稿生成了哪些知识点」。
CREATE TABLE IF NOT EXISTS draft (
  draft_id     TEXT PRIMARY KEY,
  title        TEXT NOT NULL DEFAULT '',      -- 可选标题（缺省时由内容首行生成）
  content      TEXT NOT NULL,                 -- 原始材料（Markdown，可编辑）
  status       TEXT NOT NULL DEFAULT 'active',-- active/archived
  processed_at TEXT,                          -- 最近一次处理时间（null = 从未处理）
  result_json  TEXT NOT NULL DEFAULT '{}',    -- 处理结果摘要 JSON（created/ids/roots）
  note         TEXT NOT NULL DEFAULT '',      -- 备注
  create_time  TEXT NOT NULL,
  update_time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_draft_status  ON draft(status, update_time DESC);

-- R4 评论区（AI 模拟学生）：模拟学生向知识点/题目提问挑刺，暴露讲解不足。
-- 目标是「建议」而非自动改写：建议由老师模型采纳后走正常 update 流程（存历史版本）。
-- target_type = knowledge（知识点）/ question（题目）。
-- status = open（待处理）/ adopted（已采纳，指建议已被应用）/ dismissed（已忽略）。
CREATE TABLE IF NOT EXISTS comment (
  comment_id  TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,                 -- knowledge/question
  target_id   TEXT NOT NULL,                 -- 知识点 ID 或题目 ID
  role        TEXT NOT NULL DEFAULT '学生',   -- 模拟学生角色名（预设角色）
  persona     TEXT NOT NULL DEFAULT '',      -- 角色特征描述（"基础薄弱/爱钻牛角尖/跳步质疑"）
  content     TEXT NOT NULL,                 -- 评论正文（提问/挑刺）
  suggestion  TEXT NOT NULL DEFAULT '',      -- AI 给出的讲解优化建议（可为空）
  status      TEXT NOT NULL DEFAULT 'open',  -- open/adopted/dismissed
  source      TEXT NOT NULL DEFAULT 'ai',    -- ai/manual（预留真人社区）
  model       TEXT NOT NULL DEFAULT '',      -- 生成该评论的模型（追溯）
  create_time TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_target ON comment(target_type, target_id, create_time DESC);
CREATE INDEX IF NOT EXISTS idx_comment_status ON comment(status);

-- 元信息表：记录 schema 版本，便于后续迁移
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`
