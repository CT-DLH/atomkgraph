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
  // SM-2 参数（掌握度的事实源）
  ease_factor: number
  interval_days: number
  last_review_at: string | null
  repetitions: number
  source: KnowledgeSource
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
  answer: string
  analysis: string
  difficulty: number
  relate_knowledge_ids: string[]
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
