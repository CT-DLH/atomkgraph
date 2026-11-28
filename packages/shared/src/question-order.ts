// 题目排序的**唯一真相源**（R61）。
//
// 为什么必须只有一份：排序在两条路径上都要用——
//   · 服务端 SQL（`ORDER BY` 决定分页边界与「前 N 条」）；
//   · 前端本地（对已取回的一批做二次筛选/重排）。
// 两边各写一份必然漂移，症状是「翻页后同一道题出现在两页」或
// 「详情页显示的前 3 条 ≠ 题库视图的前 3 条」——都极难复现。
// 项目里已有同类先例：R41 的小问判分口径放在 `@atomkgraph/shared/subquestions`，
// 注释原话是「两边各写一份必然漂成『页面显示能判分、提交后却永远判错』」。
//
// 与 SQL 的等价性由 `scripts/test-question-order.ts` 用真库数据逐位锁定：
// `questionLayerSql()` 生成 ORDER BY 片段，测试把它与 `compareQuestions` 对跑。

/**
 * 题目的层级分类。
 *
 * 判据只有一个：**活关联知识点数**（`live_links`）。刻意不用掌握度——
 * 掌握度在当前数据里只有 4/994 个知识点有记录（R5 的 SM-2 尚未成为使用路径），
 * 拿它排序等于按噪声排。等掌握度真正上线，再作为**层内**的次级排序键引入。
 */
export type QuestionTier =
  /** 单点题：只关联 1 个知识点。答错能立刻定位到唯一原因。 */
  | 'basic'
  /** 综合题：关联 ≥2 个知识点。答错时不知道是哪一个不会——所以排在基础题之后。 */
  | 'comprehensive'
  /** 未关联：0 条活关联（含「只有失效关联」的情况）。按知识点根本练不到。 */
  | 'unlinked'

/**
 * 层级排序权重。
 *
 * `unlinked` 排**最后**（不是最前）：这些题没有关联点可记掌握度、也没法按知识点
 * 训练，排在最前面会误导成「最基础的题」。
 */
export const TIER_RANK: Record<QuestionTier, number> = {
  basic: 0,
  comprehensive: 1,
  unlinked: 2,
}

/** 活关联数 → 层级。`≤0` 一律 `unlinked`（负数在数据里不存在，防御性处理）。 */
export function questionTier(liveLinks: number): QuestionTier {
  if (!Number.isFinite(liveLinks) || liveLinks <= 0) return 'unlinked'
  return liveLinks === 1 ? 'basic' : 'comprehensive'
}

/** `compareQuestions` 需要的最小字段集。`Question` 与 SQL 投影都能满足。 */
export interface OrderableQuestion {
  tier?: QuestionTier
  /** 活关联知识点数（未给时由 `tier` 反推，或视为 0） */
  live_links?: number
  /**
   * 难度系数 = **得分期望比例**（0-1，**越大越简单**）。
   * 排序时取 `b.difficulty - a.difficulty`（先易后难）。
   */
  difficulty: number
  /** 卷内排序键（`paper.part.sort_order * 10000 + 卷内序号`）；0 = 未归卷，排最后 */
  paper_order?: number
  /** 卷面题号，原样保留（`3` / `(1)` / `2.1` / `一`）。仅作同序时的稳定比较。 */
  paper_no?: string
  question_id: string
}

/**
 * 排序比较器：**基础题 → 综合题（按关联数升序）→ 未关联**。
 *
 * 逐位对应的 SQL（见 `questionOrderSql`）：
 * ```sql
 * ORDER BY <tier_rank>, live_links, difficulty DESC, paper_order, paper_no, question_id
 * ```
 *
 * 每一级的理由：
 * 1. `tier`——核心诉求：综合题的优先级放到基础题下面；
 * 2. `live_links`——同为综合题，2 个知识点的排在 5 个知识点的前面（由浅入深）；
 * 3. `difficulty DESC`——同档内先易后难（`difficulty` 越大越简单，别写反）；
 * 4. `paper_order`——**只作为跨卷的稳定次级键**。真正的卷面顺序请用
 *    `sort='paper_order'` 模式（或直接看卷详情，它默认就是卷面序）：
 *    不同卷的 `paper_order` 之间没有可比性，放在 difficulty 之前会让
 *    「全局列表被卷内位置打散」。
 * 5. `paper_no`——同上，纯稳定次级键；
 * 6. `question_id`——末位兜底，保证**全序严格确定**。没有它，`offset` 分页
 *    会在并列元素上跳题或重复（SQLite 对并列行不保证稳定顺序）。
 *
 * ⚠️ `paper_no` 的字符串比较**刻意用裸 `<` / `>`**，不用 `localeCompare({numeric:true})`。
 * 原因：SQLite 的默认排序规则是 BINARY（逐字节），`'10' < '2'`；而 numeric 比较是
 * `'2' < '10'`。两边不一致会让「SQL 排序」与「JS 排序」在同一批数据上给出不同顺序——
 * 这正是本模块要消灭的漂移（实测 500 条随机数据在第 1 位就分叉）。
 * 人类友好的数字序由 `paper_order` 保证（它是真正的整数排序键）。
 */
export function compareQuestions(a: OrderableQuestion, b: OrderableQuestion): number {
  const ra = TIER_RANK[tierOf(a)]
  const rb = TIER_RANK[tierOf(b)]
  if (ra !== rb) return ra - rb

  const la = linksOf(a)
  const lb = linksOf(b)
  if (la !== lb) return la - lb

  if (a.difficulty !== b.difficulty) return b.difficulty - a.difficulty

  const pa = a.paper_order ?? 0
  const pb = b.paper_order ?? 0
  if (pa !== pb) return pa - pb

  const na = a.paper_no ?? ''
  const nb = b.paper_no ?? ''
  // 裸比较，与 SQLite BINARY 排序规则逐字节一致（原因见上方 doc）
  if (na !== nb) return na < nb ? -1 : 1

  return a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0
}

/** 层级：优先用显式 `tier`，否则由 `live_links` 推。 */
function tierOf(q: OrderableQuestion): QuestionTier {
  if (q.tier) return q.tier
  return questionTier(q.live_links ?? 0)
}

/** 活关联数：优先用显式值，否则由 `tier` 给一个同序的代表值。 */
function linksOf(q: OrderableQuestion): number {
  if (typeof q.live_links === 'number') return q.live_links
  // 没有精确值时必须保证**与 tier 同序**：basic < comprehensive，unlinked 归 0。
  switch (tierOf(q)) {
    case 'basic':
      return 1
    case 'unlinked':
      return 0
    default:
      return 2
  }
}

/**
 * 排序模式。`priority` 是默认（就是上面那套）；其余供 UI 显式切换。
 *
 * 之所以把模式也放进 shared：前端下拉与后端 `sort` 参数的取值必须一致，
 * 两处各写一份字符串常量迟早对不上（拼错的值会被后端当默认值，静默换排序）。
 */
export const QUESTION_SORTS = [
  'priority',
  'difficulty_desc',
  'difficulty_asc',
  'paper_order',
  'recent',
  'coverage_desc',
] as const

export type QuestionSort = (typeof QUESTION_SORTS)[number]

export function isQuestionSort(v: unknown): v is QuestionSort {
  return typeof v === 'string' && (QUESTION_SORTS as readonly string[]).includes(v)
}

/**
 * 活关联数的 SQL 表达式（**固定别名**）。
 *
 * 为什么不让调用方传表达式（曾经的设计）：那个参数是个陷阱——
 * 传 `q.live_links`（列不存在）、传 `live.n`（正确）、传 `l.n`（别名写错）
 * 都能编译通过，只在运行时抛 `no such column`。而调用方（routes / repo）
 * 各有各的表别名，写错的概率极高。
 *
 * 现在改成：**别名由本模块规定**，调用方必须用 `QUESTION_LIVE_CTE` 定义 CTE，
 * 并把结果 LEFT JOIN 成别名 `live`。这样 `live.n` 在任何调用点都成立。
 */
export const QUESTION_LIVE_ALIAS = 'live'
export const QUESTION_COVERAGE_EXPR = `${QUESTION_LIVE_ALIAS}.n`

/**
 * 每题「活关联知识点数」的 CTE。
 *
 * 调用方必须把它放在查询最前面（可与其他 CTE 并列），并 `LEFT JOIN` 成别名 `live`：
 * ```sql
 * WITH ${QUESTION_LIVE_CTE_SQL}, ...
 * SELECT ... FROM question q LEFT JOIN live ON live.question_id = q.question_id
 * ```
 * `LEFT JOIN` 而非 `JOIN` 是必须的：零关联的题也要出现在列表里（`live.n` 为 NULL，
 * 由 `COALESCE` 归 0 → 层级 `unlinked`）。用内连接会把 18 道未关联题整批藏掉。
 *
 * 别名固定为 `live`，不提供「换一个别名」的变体：`QUESTION_LIVE_CTE_SQL.replace('live AS', 'x AS')`
 * 这种字符串替换是脆的——模板文字一改（换行、多个空格）替换就静默失效。
 */
export const QUESTION_LIVE_CTE_SQL = `${QUESTION_LIVE_ALIAS} AS (
  SELECT qk.question_id AS question_id, COUNT(*) AS n
    FROM question_knowledge qk
    JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
   GROUP BY qk.question_id
)`

/** 完整的 `WITH` 前缀（含 `WITH` 关键字），供只用一个 CTE 的调用方直接用。 */
export const QUESTION_LIVE_CTE = `WITH ${QUESTION_LIVE_CTE_SQL}`

/**
 * 「知识点 → 树深度」的递归 CTE（别名 `depth(id, d)`）——**唯一一份**。
 *
 * 归属节点 = 关联点里深度最大的那个，这个口径在三处都要用（主查询、按知识点分组、
 * 答题记掌握度的落点）。三处各写一遍必然漂成「视图说这题属于『数列极限』、答错却把
 * 掌握度记到『微积分』上」，所以收敛到这里，由调用方 `WITH RECURSIVE` 一次带出。
 *
 * ⚠️ 递归步的 `+k.deleted_at IS NULL`——那个 `+` 不是笔误，删掉它性能塌一个数量级。
 * SQLite 会把 `IS NULL` 当成 `deleted_at=?` 的等值约束，于是认为走 `idx_knowledge_deleted`
 * 更划算；而软删行只占少数，`deleted_at IS NULL` 几乎匹配全表。一旦选中它，递归步的
 * join 顺序翻成「外层扫全部活节点 × 内层 SCAN 已展开集合」= O(n²)。真库实测：
 * `SCAN depth` 在内层的版本 100ms，`idx_knowledge_parent` 版本 0.9ms。
 * 一元 `+` 是 SQLite 文档里的索引抑制写法：它让该表达式**不可能**用索引，
 * join 顺序就只剩「SCAN depth（外层）× SEARCH k USING INDEX idx_knowledge_parent」这一条路。
 * `+NULL IS NULL` 仍为真，语义逐位不变（行数实测一致）。
 *
 * 与 `QUESTION_LIVE_CTE_SQL`、`QUESTION_DOMAIN_CTE_SQL` 并列使用（一个 `WITH`，逗号分隔）：
 * ```sql
 * WITH ${QUESTION_LIVE_CTE_SQL}, ${QUESTION_DEPTH_CTE_SQL}
 * ```
 * 注意别名是两列 `depth(id, d)`，与只有 `id` 的子树 CTE 不同。
 */
export const QUESTION_DEPTH_CTE_SQL = `depth(id, d) AS (
  SELECT knowledge_id, 0 FROM knowledge WHERE parent_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT k.knowledge_id, depth.d + 1 FROM knowledge k JOIN depth ON k.parent_id = depth.id
   WHERE +k.deleted_at IS NULL
)`

/**
 * 「归属节点」子查询的**唯一**生成器——正文只写一遍。
 *
 * 两个形态：**相关形态**（`'q.question_id'`，用在列表/分组的 SELECT 里，靠外层 `q` 关联）
 * 与**参数形态**（`'?'`，用在对单题的查询里）。之所以做成一个函数而不是两个常量：
 * 这段正文此前被抄了三份，其中两份已经漂移出「漏了软删过滤」的真 bug——症状是
 * 「题库视图的面包屑带出已删祖先、知识点视图不带」。`deleted_at IS NULL` 只允许存在一次。
 *
 * ⚠️ 依赖查询里已有 `QUESTION_DEPTH_CTE_SQL`（别名 `depth`）。
 */
function ownerSubquery(questionIdExpr: string): string {
  return `(SELECT qk_o.knowledge_id FROM question_knowledge qk_o
   JOIN knowledge k_o ON k_o.knowledge_id = qk_o.knowledge_id AND k_o.deleted_at IS NULL
   LEFT JOIN depth ON depth.id = qk_o.knowledge_id
  WHERE qk_o.question_id = ${questionIdExpr}
  ORDER BY COALESCE(depth.d, 0) DESC, qk_o.create_time LIMIT 1)`
}

/**
 * 「归属节点」子查询（**相关形态**）：该题**深度最大**的活关联（标量，取一行）。
 *
 * ⚠️ 依赖查询里已有 `QUESTION_DEPTH_CTE_SQL`（别名 `depth`）。
 *
 * 之所以必须是**同一个字符串**而不是「各写一份」：这段口径同时喂给
 * 主查询的 `owner_knowledge_id`（前端按它分桶）与 `groupsByKnowledge` 的 `owner_id`
 * （后端分组键）。各写一份的表现是「按 owner 分桶时出现后端分组里没有的 id」，
 * 而分桶失败的 UI 只会显示 `(加载中…)`——不报错、不抛异常，最难查。
 */
export const QUESTION_OWNER_SUBQUERY = ownerSubquery('q.question_id')

/**
 * 「归属节点」子查询（**参数形态**）：绑定一个 `?` = 题目 id。
 *
 * 只能配 `QUESTION_DEPTH_CTE_SQL` 一起用（依赖别名 `depth`）。供
 * `QuestionRepository.deepestKnowledgeId`（逐题查归属）这类拿不到 `q` 别名的调用点，
 * 与相关形态共用同一段正文——答题记掌握度的落点必须和视图显示的分组是同一个节点。
 */
export const QUESTION_OWNER_SUBQUERY_PARAM = ownerSubquery('?')

/**
 * 「知识点 → 根」的标题链 CTE（别名 `up`），锚点与递归**都**过滤软删。
 *
 * 软删过滤不能漏（漏过一次）：漏了会让题库视图的面包屑带出已删祖先的标题，
 * 而知识点视图走 `findById`（有过滤）不带——同一个节点在两条路径上给出两套层级。
 *
 * `+k.deleted_at` 的一元 `+` 抑制索引，理由同 `QUESTION_DEPTH_CTE_SQL`（不等值会让
 * `idx_knowledge_deleted` 勾走 join 顺序）。
 *
 * 注意本常量的别名 `up` 与 `KNOWLEDGE_ROOT_CTE_SQL` 相同，但两者语义不同
 * （一个往上取标题链，一个往上取顶级根），且**不同时出现**在一个 `WITH` 里。
 * `WITH RECURSIVE` 前缀由调用方拼（约定同 `KNOWLEDGE_ROOT_CTE_SQL`）。
 */
export const KNOWLEDGE_ANCESTOR_CTE_SQL = `up(id, title, parent_id, depth) AS (
  SELECT knowledge_id, title, parent_id, 0 FROM knowledge
   WHERE knowledge_id = ? AND deleted_at IS NULL
  UNION ALL
  SELECT k.knowledge_id, k.title, k.parent_id, up.depth + 1
    FROM knowledge k JOIN up ON k.knowledge_id = up.parent_id
   WHERE +k.deleted_at IS NULL
)`

/**
 * 「从某个节点往下展开子树」的递归 CTE（别名默认 `sub`，单列 `id`）。
 *
 * 三个调用点只差**锚点**（给定 id / 参数占位 / 全部 is_orphan 暂存根），递归体完全一样，
 * 所以只把锚点做成参数。`+c.deleted_at` 的理由与 `QUESTION_DEPTH_CTE_SQL` 一致——
 * 子树展开同样会被 `idx_knowledge_deleted` 勾走 join 顺序（实测 21.5ms → 0.12ms）。
 *
 * @param anchorSql 种子查询，必须只产出一列 id。例：`'SELECT ?'`
 */
export function knowledgeSubtreeCteSql(anchorSql: string, alias = 'sub'): string {
  return `${alias}(id) AS (
  ${anchorSql}
  UNION ALL
  SELECT c.knowledge_id FROM knowledge c JOIN ${alias} ON c.parent_id = ${alias}.id
   WHERE +c.deleted_at IS NULL
)`
}

/**
 * 「知识点 → 顶级根」的递归 CTE（别名 `up`）。
 *
 * 顶级根 = `parent_id IS NULL AND is_orphan = 0`——暂存节点（R10）不算领域。
 * `+k.deleted_at` 的索引抑制理由见 `QUESTION_DEPTH_CTE_SQL`（实测 88ms → 0.87ms）。
 */
export const KNOWLEDGE_ROOT_CTE_SQL = `up AS (
  SELECT knowledge_id AS id, knowledge_id AS root FROM knowledge
   WHERE parent_id IS NULL AND deleted_at IS NULL AND is_orphan = 0
  UNION ALL
  SELECT k.knowledge_id, up.root FROM knowledge k JOIN up ON k.parent_id = up.id
   WHERE +k.deleted_at IS NULL
)`

/**
 * `up`（知识点 → 顶级根）+ `domains`（每题涉及几个领域）两段 CTE，**必须一起用**：
 * `up` 单独存在没有意义，`domains` 依赖它。
 *
 * 与 `QUESTION_LIVE_CTE_SQL` 并列使用（注意 `WITH` 只能出现一次，逗号分隔）：
 * ```sql
 * WITH ${QUESTION_LIVE_CTE_SQL}, ${QUESTION_DOMAIN_CTE_SQL}
 * ```
 * `domains` 用 `LEFT JOIN`：零关联的题 `n` 为 NULL → `COALESCE` 归 0。
 */
export const QUESTION_DOMAIN_CTE_SQL = `${KNOWLEDGE_ROOT_CTE_SQL}, domains AS (
  SELECT qk.question_id AS question_id, COUNT(DISTINCT up.root) AS n
    FROM question_knowledge qk
    JOIN knowledge k ON k.knowledge_id = qk.knowledge_id AND k.deleted_at IS NULL
    JOIN up ON up.id = qk.knowledge_id
   GROUP BY qk.question_id
)`

/**
 * 一个排序键：SQL 表达式 + 方向 + 游标字段名。
 *
 * 为什么把「游标字段名」也放进排序键：keyset 分页的 WHERE 谓词必须与
 * ORDER BY **逐键对应**（第 k 键相等时比较第 k+1 键）。两者各写一份，
 * 迟早出现「排序按 difficulty、游标按 create_time」这种错位——
 * 症状是翻页时静默跳题，且只在特定并列数据上复现。
 */
export interface OrderKey {
  /** 游标里的字段名（同时是 `ORDER BY` 的语义标识） */
  name: string
  /** SQL 表达式。**必须是白名单常量**，绝不拼接调用方输入。 */
  sql: string
  dir: 'ASC' | 'DESC'
  /** 该键是否可能取 NULL（NULL 在 keyset 比较里要特殊处理） */
  nullable?: boolean
}

/**
 * 排序键列表（**唯一真相源**）。
 *
 * `ORDER BY` 片段、keyset 游标谓词、以及前端的 `compareQuestions`
 * 三者都由它派生——这是「排序不漂移」的结构性保证，而不是靠三处手工同步。
 *
 * 每个模式的键序都**以 `question_id` 收尾**：它非空且唯一，于是全序严格确定，
 * keyset 分页的最后一键永远能可靠地推进（不会因为整行并列而卡住或跳题）。
 */
export function questionOrderKeys(sort: QuestionSort = 'priority'): OrderKey[] {
  const n = QUESTION_COVERAGE_EXPR
  // 层级表达式：与 `questionTier` 逐字对应（0 基础 / 1 综合 / 2 未关联）
  const tierSql = `CASE WHEN COALESCE(${n}, 0) <= 0 THEN 2 WHEN COALESCE(${n}, 0) = 1 THEN 0 ELSE 1 END`
  /** 收尾键：非空唯一，保证全序严格确定 */
  const tiebreak: OrderKey = { name: 'question_id', sql: 'q.question_id', dir: 'ASC' }

  switch (sort) {
    case 'difficulty_desc':
      return [
        { name: 'difficulty', sql: 'q.difficulty', dir: 'DESC' },
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        { name: 'paper_order', sql: 'q.paper_order', dir: 'ASC' },
        { name: 'paper_no', sql: 'q.paper_no', dir: 'ASC' },
        tiebreak,
      ]
    case 'difficulty_asc':
      return [
        { name: 'difficulty', sql: 'q.difficulty', dir: 'ASC' },
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        { name: 'paper_order', sql: 'q.paper_order', dir: 'ASC' },
        { name: 'paper_no', sql: 'q.paper_no', dir: 'ASC' },
        tiebreak,
      ]
    case 'paper_order':
      // 卷面顺序优先。散题（paper_order = 0）排最后，所以先按「有没有归卷」分组：
      // 把 0 当成「第 0 题」会让散题插到卷首，那是错的。
      return [
        { name: 'has_paper', sql: 'CASE WHEN COALESCE(q.paper_order, 0) = 0 THEN 1 ELSE 0 END', dir: 'ASC' },
        { name: 'paper_order', sql: 'q.paper_order', dir: 'ASC' },
        { name: 'paper_no', sql: 'q.paper_no', dir: 'ASC' },
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        tiebreak,
      ]
    case 'recent':
      return [
        { name: 'create_time', sql: 'q.create_time', dir: 'DESC' },
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        tiebreak,
      ]
    case 'coverage_desc':
      return [
        { name: 'coverage', sql: `COALESCE(${n}, 0)`, dir: 'DESC' },
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        { name: 'difficulty', sql: 'q.difficulty', dir: 'DESC' },
        { name: 'paper_order', sql: 'q.paper_order', dir: 'ASC' },
        { name: 'paper_no', sql: 'q.paper_no', dir: 'ASC' },
        tiebreak,
      ]
    case 'priority':
    default:
      return [
        { name: 'tier', sql: tierSql, dir: 'ASC' },
        { name: 'coverage', sql: `COALESCE(${n}, 0)`, dir: 'ASC' },
        { name: 'difficulty', sql: 'q.difficulty', dir: 'DESC' },
        { name: 'paper_order', sql: 'q.paper_order', dir: 'ASC' },
        { name: 'paper_no', sql: 'q.paper_no', dir: 'ASC' },
        tiebreak,
      ]
  }
}

/**
 * 排序模式 → SQL `ORDER BY` 片段。
 *
 * 前置条件：查询里必须已有 `QUESTION_LIVE_CTE_SQL` 定义的 `live` CTE，
 * 且已 `LEFT JOIN live ON live.question_id = q.question_id`（见上）。
 */
export function questionOrderSql(sort: QuestionSort = 'priority'): string {
  return questionOrderKeys(sort)
    .map((k) => `${k.sql} ${k.dir}`)
    .join(', ')
}

/** 一行参与排序的值（游标就是它的序列化）。 */
export type QuestionCursor = Record<string, string | number | null>

function toComparable(v: unknown): string | number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (v === null || v === undefined) return ''
  return String(v)
}

/**
 * 生成 keyset 分页的 WHERE 谓词（字典序比较），返回 `{ sql, params }`。
 *
 * 语义（对键序 `k1, k2, …, kn` 各带方向）：
 * ```
 * (k1 OP1 v1)
 * OR (k1 = v1 AND k2 OP2 v2)
 * OR (k1 = v1 AND k2 = v2 AND k3 OP3 v3)
 * ...
 * ```
 * 这样翻到第 N 页时不必 `OFFSET` 扫前面所有行——深分页不会随页数变慢。
 *
 * **为什么必须用它而不是 `LIMIT/OFFSET`**：`OFFSET` 在数据变动时会跳题/重复。
 * 用户的场景里导入与编辑都很频繁，翻页期间库里多出/少掉几行是常态。
 *
 * 游标缺键时返回 `null`（视为「不合法游标」），由调用方决定是 400 还是从头开始——
 * 这里不静默降级成「忽略该键」，那会悄悄改变排序语义。
 */
export function questionCursorPredicate(
  sort: QuestionSort,
  cursor: QuestionCursor | null | undefined,
): { sql: string; params: unknown[] } | null {
  if (!cursor) return null
  const keys = questionOrderKeys(sort)
  if (keys.length === 0) return null
  // 最后一键是 question_id：游标必须带它，否则无法推进（整行并列时会卡住）
  const last = keys[keys.length - 1]!
  if (cursor[last.name] === undefined || cursor[last.name] === null) return null

  const ors: string[] = []
  const params: unknown[] = []
  for (let i = 0; i < keys.length; i++) {
    const ands: string[] = []
    // 前面的键全部相等
    for (let j = 0; j < i; j++) {
      const k = keys[j]!
      const v = cursor[k.name]
      if (v === undefined || v === null) {
        // 前面的键缺失 → 这个分支无法表达，跳过（仍可能由更长的分支覆盖）
        ands.length = 0
        break
      }
      ands.push(`${k.sql} = ?`)
      params.push(toComparable(v))
    }
    if (ands.length !== i) continue
    const k = keys[i]!
    const v = cursor[k.name]
    if (v === undefined || v === null) continue
    // 方向决定不等号：DESC 时「更靠后」= 值更小
    ands.push(`${k.sql} ${k.dir === 'DESC' ? '<' : '>'} ?`)
    params.push(toComparable(v))
    ors.push(`(${ands.join(' AND ')})`)
  }
  if (ors.length === 0) return null
  return { sql: `(${ors.join(' OR ')})`, params }
}

/** 把一行排序值编码成游标（前端原样回传，不做解释）。 */
export function encodeQuestionCursor(row: QuestionCursor): string {
  return Buffer.from(JSON.stringify(row), 'utf8').toString('base64url')
}

/**
 * 把一行排序值编码成游标（前端原样回传，不做解释）。
 *
 * ⚠️ 编码/解码刻意留在**服务端**（`packages/core/src/question-cursor.ts`），
 * 不放在本模块：本模块被 `apps/web` 打进浏览器包，而 base64 + Buffer 是 Node API。
 * 前端只需要**透传**游标字符串，不需要理解它。
 */

/**
 * 从一行结果里按当前排序键取出游标值。
 *
 * 纯数据变换（无 Buffer/Node API），所以可以放在 shared——服务端用它从
 * 查询结果行里抠出游标字段。
 */
export function cursorFromRow(sort: QuestionSort, row: QuestionCursor): QuestionCursor {
  const out: QuestionCursor = {}
  for (const k of questionOrderKeys(sort)) {
    out[k.name] = row[k.name] ?? null
  }
  return out
}

/** 层级的中文标签（UI 与提示文案共用，避免前端再写一份）。 */
export const TIER_LABEL: Record<QuestionTier, string> = {
  basic: '基础',
  comprehensive: '综合',
  unlinked: '未关联',
}
