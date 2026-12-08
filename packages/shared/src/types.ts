// AtomKGraph 核心领域类型（依据计划书 5.1-5.7）

// 交互可视化类型定义在同目录，与 types 无循环依赖（visualizations.ts 不反向 import 本文件）。
import type { KnowledgeVisual } from './visualizations.js'

/** 知识形态分型（5.0） */
export type KnowledgeType =
  | 'mechanism'
  | 'derivation'
  | 'fact'
  | 'argument'
  | 'skill'

/**
 * 复核状态。
 * - `default`  正常（人工录入，或 AI 抽题但没有任何「待确认」信号）
 * - `pending`  AI 抽出来的题里带了待人工确认的信号（公式不确定 / 题干被改写）。
 *              由 L3 落库时按 `ExtractedQuestion.needs_review` 写入——**不能丢**，
 *              丢了就等于把「模型猜的公式」当确定答案收进复习队列。
 * - `reviewed` 人工复核过
 * - `rejected` 人工否决
 */
export type ReviewStatus = 'default' | 'pending' | 'reviewed' | 'rejected'

/**
 * v25：题目**手动**掌握度标记——用户在题库里自己打，用于「这道题我还没掌握，先记下来」。
 *
 * 与系统算的 SM-2 掌握度**正交**：那条是客观答题的历史统计，这条是用户的主观即时判断。
 * 两者并存、互不覆盖——把手动标记做成「系统分的某种状态」会让「想标记但系统分已高」
 * 的场景无法表达（用户记得自己当时没做对，即使历史统计后来算上去了）。
 *
 * 用枚举（两态）而非布尔，是为「不会」比「不熟练」更严重这一层语义留出可扩展性；
 * 空串 `''` = 未标记，与"没有列"的旧数据归一口径一致。
 */
export type MasteryFlag = 'unfamiliar' | 'weak'

/** 手动标记的中文显示名（题库徽标 / 复习面板用，两处共用一份避免漂移）。 */
export const MASTERY_FLAG_LABELS: Record<MasteryFlag, string> = {
  unfamiliar: '不熟练',
  weak: '不会',
}

export type KnowledgeSource =
  | 'dialog'
  | 'import'
  | 'manual'
  | 'inferred'

/**
 * 题目来源类别。
 *
 * **刻意用宽松的 `string` 而不是联合类型**（R61）。理由是一条实测教训：
 * 库里真实存在 `source='exam'` 的题目（历史导入写的「真题」标记），而
 * `Question.source` 当时声明成 `'ai' | 'manual'`，于是读路径（路由 + repo）
 * 用白名单把不认识的值**静默丢成 undefined** —— 传 `?source=exam` 的筛选
 * 会退回「不过滤」，用户以为筛了真题、看到的却是全库。
 *
 * 这正是项目明令禁止的「静默丢弃」（R21/R26 都栽在同一处）。所以：
 *   · 类型放宽为 string，**写入端不限制**（新来源不必改类型就能落库）；
 *   · 筛选端**不再白名单**，未知值返回 400 而不是当没传（见 routes.ts）；
 *   · 已知取值只作为文档与前端下拉的候选项（`KNOWN_QUESTION_SOURCES`）。
 */
export type QuestionSource = string

/** 已知的题目来源取值（前端下拉 / MCP schema 的 enum 用，**不是**合法值全集）。 */
export const KNOWN_QUESTION_SOURCES = ['ai', 'manual', 'exam'] as const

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
  /**
   * R24 参考文献（引用来源清单）：每条一项，允许 Markdown（链接/公式照常渲染）。
   *
   * **刻意不并入 `content`**：`content_hash` 只代表正文，改文献不该让它变；
   * 正文里混入文献块后，下一次改正文极容易把它删掉或复制一份。
   * 展示时由 `composeReferencesMarkdown` 追加在正文最后（视觉上就是「附在
   * 内容最后」，数据上分得清讲解与出处）。版本快照含本字段，回滚会一并还原。
   *
   * 可选字段：存量数据与测试夹具无需补齐（缺失即视为无参考文献）。
   */
  references?: string[]
  /**
   * R53 交互可视化：正文**下方**承载的自包含 HTML 交互件（算法演示 / 几何动画…）。
   *
   * 与 `references` 同一个思路——**刻意不并入 `content`**：`content_hash` 只代表正文，
   * 可视化是一次性生成的交互件，增删改不该让「正文是否改过」失真；正文里混入
   * `<style>/<script>` 后也极易被下一次改正文误删。
   *
   * 承载由前端负责（`<iframe sandbox srcdoc>`），本字段只存数据。写入前由服务层归一
   * （剔空 / 限条数 / 限字节）。可选字段：存量数据与测试夹具无需补齐（缺失即视为无可视化）。
   */
  visualizations?: KnowledgeVisual[]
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

/**
 * 导航用的知识点骨架：`Knowledge` 去掉一切**大字段**，只留树渲染需要的东西。
 *
 * 为什么必须有它：`/api/knowledge/tree` 原先返回完整实体，实测 995 节点 = **2023KB**，
 * 其中 `content` 占 1281KB（80.2%）、`viz` 占 83KB。而侧栏 / 路径查找 / 父节点候选
 * 这三个消费方只用 `knowledge_id` + `title`（侧栏多一个 `edit_count` 判「新建未编辑」）。
 * 瘦身后同一份结构约 162KB（1/12），首屏总下载从 4146KB 降到约 1MB。
 *
 * ⚠️ 骨架**不能**当详情用，也不能进任何写入路径——正文编辑器是「失焦即保存」，
 * 判据是 `md === selected.content`（见 `apps/web/src/App.tsx` 的 `saveContent`）；
 * 骨架的 `content` 是 `undefined`，一次失焦就会把 `''` 存进去**覆盖真实正文**。
 * 所以侧栏点节点必须先 `GET /api/knowledge/:id` 拿到完整实体再 `setSelected`。
 * 这也是本类型刻意不复用 `Partial<Knowledge>` 的原因：要的是「结构上就装不下正文」。
 */
export interface KnowledgeNav {
  knowledge_id: string
  title: string
  parent_id: string | null
  knowledge_type: KnowledgeType
  sort_order: number
  /** R10 未归档暂存点（顶层 `parent_id === null` 且本字段为真 = 孤立点，不是根） */
  is_orphan?: boolean
  /** 人工编辑次数（侧栏用 `=== 0` 标「新建未编辑」） */
  edit_count: number
}

/** 导航树的节点形状，与 core 的 `KnowledgeTreeNode` 同构，供前后端共用。 */
export interface KnowledgeNavNode {
  knowledge: KnowledgeNav
  children: KnowledgeNavNode[]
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

/**
 * 一题多解中的**一条解析**（R19）。
 *
 * 同一道题可能有多种解法（如「利用对称性」与「直接硬算」），每种解法各自成块、
 * 折叠展示，便于对比。`title` 可空（前端退化为「解析二 / 解析三」编号）。
 */
export interface QuestionAnalysis {
  /** 解法名，例如「解法一：利用对称性」。可为空字符串。 */
  title: string
  /** 解法正文（Markdown + LaTeX）。 */
  content: string
}

/**
 * 一题多问中的**一个小问**（R29）。
 *
 * 与 `analyses`（一题多解）**正交**：多解是「同一个问题 → 解法 A / 解法 B」（答案相同、
 * 路径不同），多问是「同一个题干 → 第 (1) 问 / 第 (2) 问」（问题不同、答案不同）。
 * 所以把小问塞进 `analyses` 会出现「解法一：第(1)问」这种 title 与内容对不上的错乱——
 * 这正是本字段存在的理由。
 *
 * 两者还可以嵌套：某个小问本身也可能有两种解法（`analyses`）。
 *
 * 母题字段的分工：`content` 只放**公共题干**；`sub_questions` 放各小问，
 * 每个小问自带 answer / analysis；母题 `answer` 只在有「总答案」时填，
 * 母题 `analysis` 放总述/通法思路，母题 `analyses` 留给「整题多解」。
 */
export interface SubQuestion {
  /**
   * 标号：`(1)` / `①` / `第一问` 等。空串 = 未标号，前端按顺序补 `(1)`、`(2)`…
   *
   * 之所以让 AI 自己写而不是一律自动编号：数学题里 `(1)(2)`、`①②`、`I.` `II.`
   * 都是常见写法，强行改成统一编号会与题干里的交叉引用（「由 (1) 可知」）对不上。
   */
  label: string
  /** 本问的提问内容。**不要重复母题题干**——公共条件已在上面的 `content` 里。 */
  content: string
  /**
   * 本问题型。省略 = 不声明（前端只看有没有 `options` 决定是否显示选项），
   * 写了就走 `normalizeQuestionType` 归一（别名 → judge/single/multiple/short）。
   */
  type?: QuestionType
  /** 选择题选项（type 为选择类时；每项只填内容，不带 `A.` 前缀）。 */
  options?: string[]
  /** 本问答案。 */
  answer?: string
  /**
   * 本问分值（R41）。省略 = 不声明，由母题 `full_score` 均分决定（都没写则每题 1 分）。
   * 只在「一题多问」时才有意义——单问题不按分值判分。
   */
  score?: number
  /** 本问解析（单条）。 */
  analysis?: string
  /** 本问多解（可选，与 `Question.analyses` 同构）——「一题多解」嵌在「一题多问」里。 */
  analyses?: QuestionAnalysis[]
}

export interface Question {
  question_id: string
  type: QuestionType
  content: string
  /** 选择题选项（JSON 数组；非选择题为空数组）。answer 存选项字母如 'A'/'ABC' */
  options: string[]
  answer: string
  analysis: string
  /**
   * 一句话考点概述（AI 生成），列表折叠行显示。
   * 空串 = 未生成，前端回退到对题干做智能截断。
   */
  summary: string
  /**
   * 一题多解的多条解析；空数组表示「只有 analysis 一条解析」（旧数据）。
   * 渲染顺序：答案块 → analyses 各块（或 analysis 单块）。
   */
  analyses: QuestionAnalysis[]
  /**
   * 一题多问的各小问（R29）；空数组 = 普通单问题，行为与从前**完全一致**。
   * 见 `SubQuestion` 里对「多问 vs 多解」的分工说明。
   */
  sub_questions: SubQuestion[]
  /**
   * 母题满分（R41）：只在「一题多问」时参与判分，用来给没写 `score` 的小问做均分。
   *
   * 语义分工：
   * - `0`（默认）= 未声明 → 各小问按 **1 分** 等权；
   * - `> 0` = 各小问**都没写** `score` 时按此值均分；写了则按写的值取，本字段只作展示口径。
   *
   * 为什么不放进 `difficulty`：那是「得分期望比例 0-1」，与「这道大题共多少分」是两个维度。
   */
  full_score: number
  difficulty: number
  relate_knowledge_ids: string[]
  /** 错因预判：学生若答错，大概率是哪个误区（错因分析/针对性复习用） */
  diagnosis_hint: string
  /** 易错点提醒：该题暴露的常见陷阱 */
  pitfall: string
  review_status: ReviewStatus
  content_hash: string
  deleted_at: string | null
  /**
   * 来源类别。**宽松 string**（见 `QuestionSource` 的说明）：
   * 库里真实存在 `exam` 等历史取值，读路径不得白名单丢弃。
   */
  source: QuestionSource
  /**
   * 来源说明（R20）：自由文本，如「高数期末卷 A·第 3 题」「MIT 6.824 2017 Final」「AI 生成」。
   * 与 `source` 的分工：`source` 是「怎么来的」（枚举），本字段是「具体出处」（给人看）。
   */
  source_detail: string
  /**
   * 导入批次号（v18，docs/15 §7.3）：一次批量导入落库的题共用同一个 batch_id，
   * 导错了可以整批撤销。空串 = 非批量导入（手工创建或单条接口写入）。
   */
  import_batch: string
  /**
   * 题干骨架（v19，R39）：数字抹成 `§` 后归一化的题干，用于召回「疑似同一道题」。
   * 与 `content_hash` 的分工见 `questionSkeleton()`：hash 相同 = 确定重复，
   * 骨架相同 = 只差数字或排版，**可能是变式**，必须交模型判定。空串 = 未计算。
   */
  content_skeleton: string
  /**
   * 变式来源（v19，R39）：本题由哪道题变出来（改数字/改条件的变式）。
   * 空串 = 非变式。指向的原题被删后这里不回填——变式是独立题目，不该跟着消失。
   */
  variant_of: string
  /**
   * v24（R61）所属卷。空串 = **散题池**（未归卷）。
   *
   * 卷只在**录入时**设置（见 `Paper` 的说明），所以存量的 291 道题全部是散题，
   * 这不是缺陷而是设计的必然结果：整卷视角的价值在「卷面顺序 + 配分」，
   * 而顺序只有录入时才知道，事后从 `source_detail` 反解已被证伪（R37）。
   */
  paper_id: string
  /** 卷内大题（`PaperPart`）id。空串 = 卷内不分大题。 */
  paper_part_id: string
  /**
   * 卷面题号，**原样保留**（`3` / `(1)` / `2.1` / `一`）。
   *
   * 与 `paper_order` 的分工：这个是**给人看的排版事实**，那个是**排序用的整数键**。
   * 刻意不做中文题号 → 数字的解析：`一、填空题(1)(2)(3)(4)` 是一个大题带 4 个空，
   * 正则只能靠猜（R37 实测每换一份卷子就要补一条规则）。
   */
  paper_no: string
  /**
   * 卷内排序键（= `part.sort_order * 10000 + 卷内序号`）。0 = 未归卷。
   *
   * **由落库层顺序生成，不由模型给**——模型给顺序等于每次跑都换一个卷面顺序。
   * 不同卷的 `paper_order` 之间没有可比性，所以它在 `compareQuestions` 里
   * 只是 difficulty 之后的稳定次级键；真正的卷面序用 `sort='paper_order'`。
   */
  paper_order: number
  /**
   * v25 手动掌握度标记（用户自己打：`unfamiliar` 不熟练 / `weak` 不会）。
   * 空串 = 未标记。与系统 SM-2 掌握度正交，见 `MasteryFlag`。
   */
  mastery_flag: string
}

/**
 * 卷的类别（R61）。
 *
 * - `exam`       一场具体考试（2025 春季微积分期末）——卷面顺序与配分最有意义
 * - `collection` 题集汇编（考研数学真题）——题来自多个来源，整卷顺序意义较弱
 * - `worksheet`  作业 / 练习册
 * - `manual`     手工散卷（用户挑选若干散题临时组卷）
 *
 * 刻意不设「题数门槛」：1 题的卷也是卷。门槛会把小卷逼进散题池，
 * 而散题池是要人工归卷的——反而增加维护成本。
 */
export type PaperKind = 'exam' | 'collection' | 'worksheet' | 'manual'

export const PAPER_KINDS: readonly PaperKind[] = ['exam', 'collection', 'worksheet', 'manual']

/** 卷（R61）。整卷视角的容器，**不在知识点树里**（避免污染掌握度聚合）。 */
export interface Paper {
  paper_id: string
  /**
   * 幂等身份：同一份材料重复导入不产生第二张卷。
   * 空串 = 手工建卷（不参与 identity_key 复用判断）。
   */
  identity_key: string
  title: string
  kind: PaperKind
  /** 年份，如 2025。null = 未声明。 */
  year: number | null
  /** 学期：春季/秋季/上/下。空串 = 未声明。 */
  term: string
  /**
   * 科目，**自由文本**（「微积分」「计算机网络」）。
   * 刻意不存知识点 id：卷的科目归属与知识树结构不必一致
   * （树里可能叫「高等数学」），绑定后改名即失效。
   */
  subject: string
  org: string
  /** 满分。0 = 未声明。 */
  total_score: number
  /** 建议用时（分钟）。0 = 未声明。 */
  duration_min: number
  source_file: string
  source_hash: string
  note: string
  /**
   * 是否人工确认过。
   * 只有 `confirmed === true` 的卷参与 `identity_key` 复用——否则一次 dry-run
   * 就会让后续导入「复用」一张没确认过的空卷。
   */
  confirmed: boolean
  create_time: string
  update_time: string
}

/**
 * 卷内大题（R61），如「一、单项选择题」。
 *
 * 单独一张表而不是卷里存 JSON：按大题统计（题型分布/得分率）要 JOIN，
 * 且「往已有卷补录一道大题」是常见操作，JSON 里插一段要读改写整行。
 */
export interface PaperPart {
  part_id: string
  paper_id: string
  title: string
  kind: string
  /** 卷面顺序（0 起）。`question.paper_order = sort_order * 10000 + 卷内序号`。 */
  sort_order: number
  /** 本大题满分。0 = 未声明。 */
  full_score: number
  /** 大题说明（「每题 2 分，共 20 分」）。 */
  instruction: string
  create_time: string
}

/**
 * 卷 + 其大题 + 题数统计（列表/详情视图用）。
 * 计数**按活关联口径**，与题目视图的层级分类同源。
 */
export interface PaperWithStats extends Paper {
  parts: Array<PaperPart & { question_count: number }>
  question_count: number
  /** 基础题数（活关联 = 1） */
  basic_count: number
  /** 综合题数（活关联 ≥ 2） */
  comprehensive_count: number
  /** 未关联题数（活关联 = 0） */
  unlinked_count: number
}

/**
 * 一次作答记录（R20）。
 *
 * 「允许多次做同一道题」的前提是每次作答**都留痕**——否则重做只是覆盖，
 * 看不出进步/退步。与 `learning_record` 的分工：那里记「对掌握度的影响」（grade），
 * 这里记「作答本身」（填了什么、对不对、花了多久）。
 */
export interface QuestionAttempt {
  attempt_id: string
  question_id: string
  /** 用户当次作答原文（选择题为选项字母）。 */
  answer: string
  /** 是否答对；简答/计算等不可判分时为 null。 */
  correct: boolean | null
  /** SM-2 grade 0-5（可判分时）。 */
  grade: number | null
  /** 用时（秒）。 */
  duration: number
  create_time: string
}

/**
 * 题目版本历史实体（R22，对齐 `KnowledgeRevision`）。
 *
 * 每次 `update` 之前存一份题目完整快照，于是「改错了想退回去」不再只能靠记忆重敲。
 * 与知识点版本的差异只有归属主体不同；字段语义与 `KnowledgeRevision` 一一对应，
 * 这样 `akg_question_revisions` / `akg_rollback_question` 与知识侧工具形状一致。
 */
export interface QuestionRevision {
  revision_id: string
  question_id: string
  /** 题目完整状态的 JSON 快照 */
  snapshot: string
  /** 变更说明（如 "edit #2"、"before rollback to rev_xxx"） */
  change_note: string
  create_time: string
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

// ---- R49 草稿节点 + 落库批次 ----
//
// 与 DraftProcessResult 的区别：那个是「处理完生成了哪些 id」的事后流水账，
// 这里是**落库前的工作集**——每条候选单独定位、单独比对，可以停在 pending 上等人看，
// 也可以逐条改、逐条丢。

/** 草稿节点定位后要做的动作。 */
export type DraftNodeAction =
  /** 库里没有这个考点 → 新建 */
  | 'create'
  /** 命中已有节点，正文要动（补内容/改表述） */
  | 'update'
  /** 命中已有节点，内容够了，只缺一条关联边 */
  | 'link'
  /** 已有节点已完整覆盖这个考点 → 不建 */
  | 'skip'
  /** 体检修复（R52）：把 absorb 节点整体并入 keep 节点 */
  | 'merge'
  /** 体检修复：改名消歧（同父同名但实际是两个概念） */
  | 'rename'
  /** 体检修复：改挂父节点（父被删/父不存在/父链成环） */
  | 'reparent'
  /** 体检修复：容器塌缩进唯一子节点（子节点上提一层，容器软删） */
  | 'collapse'
  /** 体检修复：原地改写正文（可一并改标题），回滚按 content/title/edit_count/hash 四项还原 */
  | 'rewrite'

/** 命中已有节点后，正文怎么处理。 */
export type DraftContentPolicy =
  /** 一字不动 */
  | 'skip'
  /** 整段替换 */
  | 'replace'
  /** 末尾追加（保留库里已有内容） */
  | 'append'
  /** 合并（模型给出合并后的全文，写进 content） */
  | 'merge'

/** 草稿节点状态。pending 可以反复重跑定位，不消耗已确认的结果。 */
export type DraftNodeStatus = 'pending' | 'located' | 'applied' | 'rejected'

export interface DraftNode {
  node_id: string
  draft_id: string
  /** 材料里出现的顺序（落库时按它建兄弟顺序） */
  seq: number
  title: string
  content: string
  action: DraftNodeAction
  /** update/link 命中库里哪个节点 */
  target_id: string | null
  /** create 挂在谁下面 */
  parent_id: string | null
  content_policy: DraftContentPolicy
  /** 判断理由（出问题先看这个，比翻日志快） */
  reason: string
  evidence: DraftNodeEvidence
  status: DraftNodeStatus
  create_time: string
  update_time: string
}

/**
 * 定位证据：LLM 当时**看到了什么**才做出这个判断。
 *
 * 不记这个的话，事后只能看到「它把 A 挂到了 B 下面」，看不出它是没搜到、
 * 还是搜到了但选错了——两者的修法完全不同（前者改召回，后者改提示词）。
 */
export interface DraftNodeEvidence {
  /** 检索命中（带 breadcrumb 才能看出候选挂在哪个分支） */
  hits?: Array<{
    knowledge_id: string
    title: string
    score?: number
    breadcrumb?: string[]
  }>
  /** 探查过的邻居：knowledge_id → 其子节点标题 */
  neighborhoods?: Record<string, string[]>
  /** 产生这次判断的模型（对比不同模型/prompt 的效果用） */
  model?: string
  [k: string]: unknown
}

/** 一次 apply = 一个批次，**整批可逆**。 */
export interface ApplyBatch {
  batch_id: string
  draft_id: string | null
  /** ingest（抽取流水线）/ draft（创作页）/ manual */
  source: string
  note: string
  stats: Record<string, number>
  rolled_back_at: string | null
  create_time: string
}

/** 批次明细：回滚的唯一依据（不依赖 revision 链）。 */
export interface ApplyBatchItem {
  item_id: number
  batch_id: string
  action: DraftNodeAction
  knowledge_id: string
  /** 动作前快照；create 为空对象 */
  before: Record<string, unknown>
  after: Record<string, unknown>
}

// ---- R4 评论区（AI 模拟学生）----

/** 评论挂载目标：知识点或题目。 */
export type CommentTargetType = 'knowledge' | 'question'

/**
 * 评论作者身份。
 *
 * - `ai`   AI 模拟学生（R4 挑刺产物，也是全部存量数据的身份）
 * - `user` 真人用户发帖（顶层帖子或回复）
 *
 * 与 `Comment.source`（ai/manual）的分工：`source` 是「这条评论怎么产生的事件来源」，
 * 保留给既有语义（manual = 人工补录的建议）；本字段回答的是「作者是谁」，
 * 回复链路按它区分「用户发帖」与「AI 回复」，两者刻意不合并。
 */
export type CommentAuthor = 'user' | 'ai'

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
  /** 父评论 ID；顶层帖子为 null。AI 回复挂在父帖下。 */
  parent_id: string | null
  /** 作者身份。存量数据都是 AI 挑刺产物，故为 'ai'。 */
  author: CommentAuthor
}

/** 「让 AI 挑刺」的结果：本轮生成的多条学生评论。 */
export interface CommentGenerationResult {
  target_type: CommentTargetType
  target_id: string
  comments: Comment[]
  /** 本轮调用的模型标识 */
  model: string
}
