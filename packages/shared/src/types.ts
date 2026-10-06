// AtomKGraph 核心领域类型（依据计划书 5.1-5.7）

/** 知识形态分型（5.0） */
export type KnowledgeType =
  | 'mechanism'
  | 'derivation'
  | 'fact'
  | 'argument'
  | 'skill'

export type ReviewStatus = 'default' | 'reviewed' | 'rejected'

export type KnowledgeSource =
  | 'dialog'
  | 'import'
  | 'manual'
  | 'inferred'

/** 原子知识点实体（5.1） */
export interface Knowledge {
  knowledge_id: string
  title: string
  content: string
  parent_id: string | null
  tag_ids: string[]
  knowledge_type: KnowledgeType
  weight: number
  difficulty: number
  sort_order: number
  review_status: ReviewStatus
  /** 人工编辑次数（0 = 新建未编辑，隐式待审核） */
  edit_count: number
  content_hash: string
  deleted_at: string | null
  pos_x: number
  pos_y: number
  pos_pinned: boolean
  /**
   * R10 孤立标记：true = 渐进式建树的「未归档」暂存点（录入时不必决定父节点，
   * 后续通过标签建议或手动挂接升级为树中节点）。false/缺失 = 正式节点。
   *
   * 与 `parent_id === null` 的区别：`parent_id` 为空且**未**标记为孤立时，
   * 它就是**顶层根**（如 数学 / 计算机）；两者同时成立才是未归档的孤立点。
   *
   * 可选字段：存量数据与测试夹具无需补齐（缺失即视为正式节点）。
   */
  is_orphan?: boolean
  // SM-2 参数（掌握度的事实源）
  ease_factor: number
  interval_days: number
  last_review_at: string | null
  repetitions: number
  source: KnowledgeSource
  /** R5 阅读次数（打开详情页计入，每小时冷却防刷一次） */
  read_count: number
  /** R5 最近一次阅读时间（null = 从未阅读） */
  last_read_at: string | null
  /** R5 累计停留秒数 */
  read_duration_sec: number
  create_time: string
  update_time: string
}

/** 掌握度（派生值，不存储） */
export interface Mastery {
  score: number
  status: 'new' | 'learning' | 'mastered' | 'weak'
}

/** 关联关系实体（5.6） */
export type RelationType = 'prerequisite' | 'related' | 'confusable'

export interface Relation {
  relation_id: string
  source_id: string
  target_id: string
  relation_type: RelationType
  weight: number
  source: 'ai' | 'manual'
  review_status: ReviewStatus
  create_time: string
}

/** 习题实体（5.2） */
export type QuestionType = 'judge' | 'single' | 'multiple' | 'short'

export interface Question {
  question_id: string
  type: QuestionType
  content: string
  /** 选择题选项（JSON 数组；非选择题为空数组）。answer 存选项字母如 'A'/'ABC' */
  options: string[]
  answer: string
  analysis: string
  difficulty: number
  relate_knowledge_ids: string[]
  /** 错因预判：学生若答错，大概率是哪个误区（错因分析/针对性复习用） */
  diagnosis_hint: string
  /** 易错点提醒：该题暴露的常见陷阱 */
  pitfall: string
  review_status: ReviewStatus
  content_hash: string
  deleted_at: string | null
  source: 'ai' | 'manual'
}

/** 标签实体（5.3） */
export interface Tag {
  tag_id: string
  name: string
  parent_tag_id: string | null
  description: string
}

/** 学习记录实体（5.4） */
export type RecordType = 'answer' | 'study' | 'ask' | 'review'

export interface LearningRecord {
  record_id: string
  type: RecordType
  target_id: string
  result: string | null
  duration: number
  timestamp: string
}

/** 拆解结果（Phase 0 验证用） */
export interface SplitResult {
  title: string
  content: string
  parent_hint: string | null
  knowledge_type: KnowledgeType
  children?: SplitResult[]
}


/** 知识点版本历史实体（5.7）：每次编辑前的快照，可追溯/可回滚。 */
export interface KnowledgeRevision {
  revision_id: string
  knowledge_id: string
  /** 知识点完整状态的 JSON 快照 */
  snapshot: string
  /** 变更说明（如 "edit #2"、"before rollback"） */
  change_note: string
  create_time: string
}

/** 草稿状态（R1 缓存区）：active = 活动待处理；archived = 已归档。 */
export type DraftStatus = 'active' | 'archived'

/** 缓存区草稿（R1）：暂存未处理的原始材料，由固定 AI 统一拆解入库。 */
export interface Draft {
  draft_id: string
  /** 可选标题；为空时由内容首行推导展示名 */
  title: string
  /** 原始材料（Markdown，可编辑） */
  content: string
  status: DraftStatus
  /** 最近一次处理时间（null = 从未处理） */
  processed_at: string | null
  /** 处理结果摘要（created 数量 / ids / roots），未处理时为空对象 */
  result: DraftProcessResult | null
  note: string
  create_time: string
  update_time: string
}

/** 草稿处理（AI 拆解入库）结果摘要。 */
export interface DraftProcessResult {
  created: number
  totalNodes: number
  ids: string[]
  roots: Array<{ knowledge_id: string; title: string }>
  processed_at: string
}

// ---- R4 评论区（AI 模拟学生）----

/** 评论挂载目标：知识点或题目。 */
export type CommentTargetType = 'knowledge' | 'question'

/** 评论状态：open = 待处理；adopted = 建议已采纳；dismissed = 已忽略。 */
export type CommentStatus = 'open' | 'adopted' | 'dismissed'

/** 评论（R4）：模拟学生提出的问题/挑刺 + AI 给出的讲解优化建议。 */
export interface Comment {
  comment_id: string
  target_type: CommentTargetType
  target_id: string
  /** 模拟学生角色名（预设角色，如「基础薄弱的小明」） */
  role: string
  /** 角色特征描述，驱动提问风格 */
  persona: string
  /** 评论正文（学生视角的提问/挑刺） */
  content: string
  /** AI 给出的讲解优化建议（可为空，由老师模型采纳后自行编辑 content） */
  suggestion: string
  status: CommentStatus
  /** ai = AI 模拟学生；manual = 真人（预留社区） */
  source: 'ai' | 'manual'
  /** 生成该评论的模型标识（追溯） */
  model: string
  create_time: string
}

/** 「让 AI 挑刺」的结果：本轮生成的多条学生评论。 */
export interface CommentGenerationResult {
  target_type: CommentTargetType
  target_id: string
  comments: Comment[]
  /** 本轮调用的模型标识 */
  model: string
}