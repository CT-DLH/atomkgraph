// AtomKGraph 数据层 Schema（依据计划书 5.1-5.7）
// 采用 better-sqlite3 原生 SQL 建表，保持零 ORM 心智负担、便于向量扩展。

export const SCHEMA_VERSION = 25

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
  -- R22 难度系数 = **得分期望比例**（0-1，越大越简单；0.9 = 送分题，0.3 = 难题）。
  -- 老库的 1-5 等级由 db/connection.ts 的幂等迁移换算过来。
  difficulty     REAL NOT NULL DEFAULT 0.6,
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
  -- R24 参考文献（引用来源清单）：JSON 字符串数组。刻意**不并入 content**——
  -- content_hash 只代表正文，改文献不该让它变；正文里混入文献块的话，
  -- 下一次改正文极容易把它删掉或复制一份。展示时追加在正文最后。
  --
  -- ⚠️ 列名必须是 refs 而**不能**叫 references：REFERENCES 是 SQL 保留字
  -- （外键子句 REFERENCES knowledge(...)），裸写会直接
  -- SqliteError: near "references": syntax error —— 而且是**启动即崩**（建表就失败）。
  -- 实体/接口层仍叫 references（对调用方更自然），映射见 knowledge-repo 的 rowToKnowledge。
  refs           TEXT NOT NULL DEFAULT '[]',
  -- R53 交互可视化（正文下方的可执行 HTML 区）：JSON 数组，每项
  -- { id, title, html, height?, description? }。
  --
  -- 与 refs 同一个理由**不并入 content**：可视化是一次性生成的交互件，
  -- 改它不该让 content_hash（正文指纹）变，正文也不该混进 <style>/<script>。
  -- 列名叫 viz 是短名约定（同 refs），不必写成 html / visualizations。
  viz            TEXT NOT NULL DEFAULT '[]',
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
  -- 一句话考点概述（AI 生成，列表折叠行显示）。空 = 未生成，前端回退到智能截断。
  summary             TEXT NOT NULL DEFAULT '',
  -- 一题多解：JSON 数组 [{ title, content }]；空数组表示只有 analysis 单一解析。
  analyses            TEXT NOT NULL DEFAULT '[]',
  -- 一题多问（R29）：JSON 数组 [{ label, content, type?, options?, answer?, analysis?, analyses? }]。
  -- 与 analyses **正交**：那个是「同一问题多种解法」，这个是「同一题干多个小问」。
  -- 空数组 = 普通单问题，读取路径与从前完全一致（零回归）。
  sub_questions       TEXT NOT NULL DEFAULT '[]',
  -- 母题满分（v21，R41）：**只在一题多问时**参与判分——给没写 score 的小问做均分。
  -- 0 = 未声明（各小问按 1 分等权）。与 difficulty 是两个维度：
  -- 那个是「得分期望比例 0-1」，这个是「这道大题共多少分」。
  full_score          REAL NOT NULL DEFAULT 0,
  -- R22 难度系数 = 得分期望比例（0-1，越大越简单），与 knowledge.difficulty 同语义
  difficulty          REAL NOT NULL DEFAULT 0.6,
  relate_knowledge_ids TEXT NOT NULL DEFAULT '[]', -- JSON 数组（多对多）
  diagnosis_hint      TEXT NOT NULL DEFAULT '', -- 错因预判（学生答错大概率是什么误区）
  pitfall             TEXT NOT NULL DEFAULT '', -- 易错点提醒
  review_status       TEXT NOT NULL DEFAULT 'default',
  content_hash        TEXT NOT NULL DEFAULT '',
  -- 题干骨架（v19，R39）：数字抹成 § 后归一化的题干，用于召回「疑似同一道题」的候选。
  -- 与 content_hash 的分工：那个是逐字指纹（相同 = 确定重复），这个是骨架
  -- （相同 = 只差数字或排版，**可能是变式**，必须交模型判定）。空串 = 未计算。
  content_skeleton    TEXT NOT NULL DEFAULT '',
  -- 变式关联（v19，R39）：本题材是从哪道题变出来的（改数字/改条件的变式）。
  -- 空串 = 非变式。不建外键约束：原题被删后这里留着一个失效 id 比级联删除更安全
  -- （变式本身是独立题目，不该跟着消失）。
  variant_of          TEXT NOT NULL DEFAULT '',
  deleted_at          TEXT,
  source              TEXT NOT NULL DEFAULT 'manual', -- ai/manual/exam（宽松取值，见 shared QuestionSource）
  -- 来源说明（R20）：自由文本，如「高数期末卷 A·第 3 题」「MIT 6.824 2017 Final」「AI 生成」
  -- 与 source 的分工：source 是「怎么来的」（类别），source_detail 是「具体出处」（给人看）
  source_detail       TEXT NOT NULL DEFAULT '',
  -- 导入批次号（v18，docs/15 §7.3）：一次 apply 落库的题共用一个 batch_id，
  -- 导错了能整批撤销。空串 = 非批量导入（手工/单条创建）。
  -- 之所以单独加列而不是复用 source_detail 前缀：回滚按前缀匹配要 LIKE 扫全表。
  import_batch        TEXT NOT NULL DEFAULT '',
  -- v24（R61）卷归属：空串 = 散题池（未归卷）。卷**只在录入时设置**，不从 source_detail 反解。
  paper_id            TEXT NOT NULL DEFAULT '',
  paper_part_id       TEXT NOT NULL DEFAULT '', -- 空串 = 卷内不分大题
  -- 卷面题号，**原样保留**（'3' / '(1)' / '2.1' / '一'）。给人看，不参与主排序。
  paper_no            TEXT NOT NULL DEFAULT '',
  -- 卷内排序键 = part.sort_order * 10000 + 卷内序号。由落库层顺序生成，**不由模型给**
  -- （模型给顺序 = 每次跑都不一样 = 卷面顺序会漂）。0 = 未归卷。
  paper_order         INTEGER NOT NULL DEFAULT 0,
  -- v25：手动掌握度标记（用户在题库里自己打：不熟 / 不会）。与系统算的 SM-2 掌握度**正交**：
  -- 那条是「客观答题的历史统计」，这是「用户主观的即时判断」。两者并存、互不覆盖 ——
  -- 手动标记是「这道题我现在还没搞明白，先记下来」，系统分是「按历史表现的统计」，
  -- 用一个字段承载会让「用户想标记但系统分已高」的场景没法表达。
  -- 空串 = 未标记；'unfamiliar'（不熟练）/ 'weak'（不会）。三态 + 空串共四种，用枚举而非布尔。
  mastery_flag       TEXT NOT NULL DEFAULT '',
  create_time        TEXT NOT NULL,
  update_time        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_question_hash ON question(content_hash);
-- ⚠️ idx_question_batch 不在这里建：SCHEMA_SQL 早于 migrate() 执行，
-- 而老库的 question 表还没有 import_batch 列（CREATE TABLE IF NOT EXISTS 是空操作）
-- → 在这里建会让老库 openDatabase 直接抛 "no such column"，server 起不来。
-- 它由 connection.ts 的 migrate() 在 addColumn 之后创建。
-- 同理 idx_question_paper（v24 的 paper_id 等四列）也在 migrate() 里建。

-- 作答历史（R20）：同一道题可以反复做，每次都留痕。
-- 与 learning_record 的分工：那里记的是「对掌握度的影响」（grade），这里记的是「作答本身」
-- （用户填了什么、对不对、花了多久），用于「再做一次」后的历史回看。
CREATE TABLE IF NOT EXISTS question_attempt (
  attempt_id  TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES question(question_id),
  answer      TEXT NOT NULL DEFAULT '',   -- 用户当次作答原文
  correct     INTEGER,                    -- 1/0；不可判分（简答/计算）为 NULL
  grade       INTEGER,                    -- SM-2 grade 0-5（可判分时）
  duration    INTEGER NOT NULL DEFAULT 0, -- 秒
  create_time TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qattempt_q ON question_attempt(question_id, create_time DESC);

-- 题目版本历史（R22）：与 knowledge_revision 同构，把「改错能退回去」补齐到题库侧。
-- 用独立表而不是复用 knowledge_revision：那张表的外键指向 knowledge，混用会破坏引用完整性，
-- 且按 knowledge_id 建索引的查询模式与题库完全不同。
CREATE TABLE IF NOT EXISTS question_revision (
  revision_id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES question(question_id),
  snapshot    TEXT NOT NULL,          -- JSON 快照
  change_note TEXT NOT NULL DEFAULT '',
  create_time TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qrevision_qid ON question_revision(question_id, create_time DESC);

-- 题库-知识点多对多关联表（R6）：替代 relate_knowledge_ids JSON + LIKE 查询。
-- 旧字段保留兜底（一次性迁移后代码不再读），关联查询改走本表 JOIN。
CREATE TABLE IF NOT EXISTS question_knowledge (
  question_id  TEXT NOT NULL REFERENCES question(question_id),
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  source       TEXT NOT NULL DEFAULT 'manual', -- manual/vector/ai（模型挂载）
  -- 关联把握（0-1）。手工关联恒为 1；模型挂载记它给的 confidence，便于筛出「机器也不太确定」的边。
  confidence   REAL NOT NULL DEFAULT 1.0,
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

-- R49 草稿节点：一篇草稿拆出的**逐条候选知识点**（R1 草稿区的升级）。
-- draft 的粒度是「一篇材料」，这里是材料交给 LLM 整理后的候选清单——
-- 每条单独定位、单独比对、单独决定动作，落库前可以逐条改、逐条丢。
-- 与 draft.result_json 的区别：那个只记「处理完生成了哪些 id」，是事后流水账；
-- 这里是**落库前的工作集**，可以停在 pending 上等人看。
CREATE TABLE IF NOT EXISTS draft_node (
  node_id        TEXT PRIMARY KEY,
  draft_id       TEXT NOT NULL REFERENCES draft(draft_id),
  seq            INTEGER NOT NULL DEFAULT 0,    -- 材料里出现的顺序
  title          TEXT NOT NULL,
  content        TEXT NOT NULL DEFAULT '',
  -- 定位结果（LLM 填，代码校验）：
  -- create=库里没有 / update=命中且正文要动 / link=命中但只缺关联 / skip=考点已被覆盖
  action         TEXT NOT NULL DEFAULT 'create',
  target_id      TEXT,                          -- update/link 命中库里哪个节点
  parent_id      TEXT,                          -- create 挂谁下面
  -- 命中后正文怎么处理：skip(一字不动) / replace(覆盖) / append(末尾追加) / merge(合并)
  content_policy TEXT NOT NULL DEFAULT 'skip',
  reason         TEXT NOT NULL DEFAULT '',      -- LLM 的判断理由（出问题先看这个）
  evidence_json  TEXT NOT NULL DEFAULT '{}',    -- 搜索命中 + 邻居探查的原始记录，便于复查
  status         TEXT NOT NULL DEFAULT 'pending', -- pending/located/applied/rejected
  create_time    TEXT NOT NULL,
  update_time    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_draft_node_draft ON draft_node(draft_id, seq);
CREATE INDEX IF NOT EXISTS idx_draft_node_status ON draft_node(status);

-- R49 落库批次：一次 apply = 一个 batch，**整批可逆**。
-- knowledge_revision 只能回单个节点；一次录入建 20 个改 5 个，没办法整批撤。
CREATE TABLE IF NOT EXISTS apply_batch (
  batch_id       TEXT PRIMARY KEY,
  draft_id       TEXT,
  source         TEXT NOT NULL DEFAULT 'ingest', -- ingest/draft/manual
  note           TEXT NOT NULL DEFAULT '',
  stats_json     TEXT NOT NULL DEFAULT '{}',
  rolled_back_at TEXT,
  create_time    TEXT NOT NULL
);

-- R49 批次明细：回滚的唯一依据。
-- 刻意**不走 revision 链**：revision 的 before 快照是按知识点存的，
-- 一个批次要逆序撤多条，靠它拼不出「这一批到底动了什么」。
CREATE TABLE IF NOT EXISTS apply_batch_item (
  item_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id     TEXT NOT NULL REFERENCES apply_batch(batch_id),
  action       TEXT NOT NULL,   -- create/update/link/skip
  knowledge_id TEXT NOT NULL,
  before_json  TEXT NOT NULL DEFAULT '{}', -- 动作前快照（create 为空对象）
  after_json   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_batch_item_batch ON apply_batch_item(batch_id);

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

-- R50 侧边对话 Agent：会话 + 消息（含工具调用轨迹）。
-- 会话可锚定一个知识点（anchor_id），供上下文按「工作集」裁剪（见 chat-service）。
CREATE TABLE IF NOT EXISTS chat_session (
  session_id  TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  anchor_id   TEXT,
  create_time TEXT NOT NULL,
  update_time TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_session_update ON chat_session(update_time DESC);

-- role = user / assistant / tool。
-- assistant 行 tool_calls 存本轮发起的工具调用（JSON 数组）；tool 行存对应结果。
CREATE TABLE IF NOT EXISTS chat_message (
  message_id   TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES chat_session(session_id),
  role         TEXT NOT NULL,
  content      TEXT NOT NULL DEFAULT '',
  tool_calls   TEXT NOT NULL DEFAULT '[]',
  tool_call_id TEXT,
  tool_name    TEXT,
  meta         TEXT NOT NULL DEFAULT '{}',
  create_time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_message_session ON chat_message(session_id, create_time);

-- 卷：一场考试 / 一本题集 / 一份作业（R61）。
--
-- 为什么卷必须是显式实体、而不是从 source_detail 反解：
--   「2025 期末真题」的整卷视角需要两样东西——**卷面顺序**与**配分**。
--   顺序只有录入时才知道（exercise-sheet.ts 切出来的 groups[].questions[].no 就是有序的），
--   靠事后从 source_detail 字符串反解题号这条路 R37 已经判死刑（题号正则没有尽头：
--   中文数字、(1) 子问、2.1 节号、行中间的题号……每换一份卷子就补一条规则）。
--   所以：**卷在录入时设置**，存量题进散题池（question.paper_id = ''）。
--
-- 与知识点树的关系：卷**不建在树里**。它是溯源容器，不是知识结构——
-- 挂成知识点父节点会污染 aggregateMastery 的按 parent 聚合（多出几十个假子节点）。
CREATE TABLE IF NOT EXISTS paper (
  paper_id     TEXT PRIMARY KEY,
  -- 幂等身份：同一份材料重复导入不产生第二张卷。
  --   · 卷组（试题 + 答案两份文件）：groupSourceHash(各文件 content_hash)
  --   · 单文件：该文件 content_hash
  --   · 手工建卷 / 粘贴文本：空串（不参与查重，部分索引已排除空串）
  identity_key TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL,
  -- exam=一场具体考试 / collection=题集汇编 / worksheet=作业练习 / manual=手工散卷
  kind         TEXT NOT NULL DEFAULT 'exam',
  year         INTEGER,
  term         TEXT NOT NULL DEFAULT '',   -- 春季/秋季/上/下
  -- 科目是**自由文本**而不是知识点 id：卷的科目归属与知识树结构不必一致
  -- （「高等数学」在树里可能叫「微积分」），强行绑定会在改名时失效。
  subject      TEXT NOT NULL DEFAULT '',
  org          TEXT NOT NULL DEFAULT '',
  total_score  REAL NOT NULL DEFAULT 0,    -- 0 = 未声明
  duration_min INTEGER NOT NULL DEFAULT 0, -- 0 = 未声明
  source_file  TEXT NOT NULL DEFAULT '',
  source_hash  TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  -- 0 = 导入预检产物（尚未确认）；1 = 确认过。
  -- 只有 confirmed=1 的卷参与 identity_key 复用判断——否则一次 dry-run 就会
  -- 让后续导入「复用」一张根本没确认过的空卷。
  confirmed    INTEGER NOT NULL DEFAULT 0,
  create_time  TEXT NOT NULL,
  update_time  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_identity ON paper(identity_key) WHERE identity_key <> '';
CREATE INDEX IF NOT EXISTS idx_paper_year ON paper(year DESC, create_time DESC);

-- 卷内大题（「一、单项选择题」）。sort_order 决定卷面顺序。
--
-- 为什么要单独一张表而不是卷里存 JSON：按大题统计（本题型得分率/题量）需要 JOIN，
-- 而且「往已有卷里补录一道大题」是常见操作，JSON 里插一段要读改写整行。
CREATE TABLE IF NOT EXISTS paper_part (
  part_id      TEXT PRIMARY KEY,
  paper_id     TEXT NOT NULL REFERENCES paper(paper_id),
  title        TEXT NOT NULL,
  -- choice/multiple/fill/judge/solve/proof/other
  kind         TEXT NOT NULL DEFAULT 'other',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  full_score   REAL NOT NULL DEFAULT 0,   -- 本大题满分（0 = 未声明）
  instruction  TEXT NOT NULL DEFAULT '',  -- 大题说明（「每题 2 分，共 20 分」）
  create_time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paper_part_paper ON paper_part(paper_id, sort_order);

-- 元信息表：记录 schema 版本，便于后续迁移
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`
