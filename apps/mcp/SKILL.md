---
name: atomkgraph-mcp
description: 通过 AtomKGraph MCP 工具（akg_*）操作原子知识图谱学习系统——查/建知识点、导入拆解、讲解生成、题库练习与语义搜题、答题、掌握度与复习、语义搜索、历史版本、缓存区草稿。当用户在对话中要求构建/查询知识图谱、知识点、题库、复习、掌握度、暂存未处理材料，或进行对话式知识构建（提到某主题、要求拆分/补充知识点）时使用。
---

# AtomKGraph MCP

本地优先的原子知识图谱学习系统。**所有工具经 HTTP API 调后端**（默认 `http://127.0.0.1:3939`），MCP 不直连数据库。

## 前置：后端必须已启动

所有工具都依赖后端。调用前先 `akg_health`；若失败，让用户启动：

```bash
pnpm --filter @atomkgraph/server dev
```

后端地址可用环境变量 `AKG_API_BASE` 覆盖。

## 工具速查（43 个）

### 知识库
| 工具 | 说明 |
|------|------|
| `akg_health` | 后端可用性检查 |
| `akg_create_knowledge` | 新建知识点（**自动分配图谱固定坐标**）；`parent_id` 省略为顶级，`is_orphan:true` 存为未归档孤立点 |
| `akg_import_knowledge` | 导入 Markdown/文本，AI 拆解为原子知识点树入库（单次 ≤200 点）|
| `akg_knowledge_tree` | **浏览结构的首选**：骨架树，只含名称/层级/子节点数/标签，**不含讲解正文** |
| `akg_knowledge_skeleton` | 扁平扫描全图谱（id/标题/父节点/标签/正文长度），同样无正文 |
| `akg_list_knowledge` | 全部知识点**含完整正文**——仅在确实需要全文时用 |
| `akg_knowledge_detail` | 单点详情（含正文、关联关系与标签）——要正文用这个 |
| `akg_knowledge_path` | 面包屑（到根的路径，只含标题与 id）|
| `akg_update_knowledge` | 更新字段（自动累加 edit_count）；支持 `tag_ids` |
| `akg_delete_knowledge` | 软删除（可恢复）|

#### 上下文预算：浏览 ≠ 阅读
`akg_knowledge_tree` 默认**只给节点名称**。完整实体里 95% 以上的体积是 `content`
（Markdown 讲解），而判断「这个知识点该挂到哪」根本不需要正文——实测同样数据下
骨架视图比完整实体树小 **84%~92%**。

| 想做什么 | 用什么 | 不要用 |
|----------|--------|--------|
| 看图谱长什么样、节点怎么组织 | `akg_knowledge_tree` | `akg_list_knowledge` |
| 找某个主题在哪 | `akg_knowledge_tree({filter:"级数"})` | 全量遍历 |
| 看某个节点的讲解 | `akg_knowledge_detail` | 一次性拉整棵树 |
| 逐层下钻 | `tree(rootId=…)` → `tree(rootId=子节点id, depth:0)` | `depth:0` 一次拉到底 |

参数速查：
- `depth` —— 展开层数，默认 **2**；`0` = 不限（慎用，图谱大时会很贵）
- `children` —— 每个节点最多几个子节点，默认 **20**；`0` = 不限
- `filter` —— 标题关键词（大小写不敏感），只返回**命中节点 + 它们的祖先链**
- `rootId` —— 从指定节点开始看
- `format` —— `text`（默认，更省）/ `json`（便于程序化处理）

节点后的 `(7)` 是子节点总数，`…` 表示该分支**被截断了、还有没列出来的**——
需要看全就加 `depth` / `children`，或对那个节点用 `rootId` 下钻。


### 学习 / 复习
| 工具 | 说明 |
|------|------|
| `akg_answer` | 对知识点直接打 SM-2 分（grade 0-5）|
| `akg_due_reviews` | 到期复习队列 |
| `akg_complete_review` | 标记复习完成 |
| `akg_progress` | 全部节点聚合掌握度（0-100）|
| `akg_weak_points` | 薄弱知识点列表 |

### 标签 / 题目 / 关系
| 工具 | 说明 |
|------|------|
| `akg_create_tag` | 建分层标签 |
| `akg_tag_tree` | 标签树 |
| `akg_create_question` | 建题并关联知识点（多对多）；支持 `options`（选择题选项）、`diagnosis_hint`（错因预判）、`pitfall`（易错点）|
| `akg_create_relation` | 建关联（prerequisite/related/confusable，**幂等**）|

### 题库练习（模块4）
| 工具 | 说明 |
|------|------|
| `akg_quiz_answer` | 对**题目**作答并批改（客观题自动判分 + 更新掌握度）|
| `akg_wrong_set` | 错题集 |
| `akg_draw_questions` | 按知识点集合随机抽题 |

### 语义检索 & 历史版本（Phase 3/4）
| 工具 | 说明 |
|------|------|
| `akg_search` | 向量语义搜索知识点（需 embedding key）|
| `akg_reindex` | 重建向量索引（缓存重建）|
| `akg_knowledge_revisions` | 某知识点的历史版本列表（最近优先，含快照）|
| `akg_rollback_knowledge` | 回滚到指定历史版本（回滚前先存当前状态）|

### 题库向量检索（R6）
| 工具 | 说明 |
|------|------|
| `akg_question_search` | 语义搜题（按自然语言查最相近题目，需 embedding key）|
| `akg_reindex_questions` | 重建题目向量索引 |
| `akg_auto_link` | 触发某知识点与语义相近题目的自动关联 |

### 缓存区 / 草稿区（R1）
> 用于暂存**未处理的原始材料**（跨学科、格式混乱皆可），再由固定模型 + 固定拆解规范统一入库。

| 工具 | 说明 |
|------|------|
| `akg_draft_create` | 存草稿（不触发拆解）；`content` 必填，`title` 可选 |
| `akg_draft_list` | 列草稿；`status` = `active`（活动）/ `archived`（归档），省略为全部 |
| `akg_draft_get` | 读草稿全文（含上次处理结果摘要）——**AI 消费材料内容用这个** |
| `akg_draft_update` | 编辑草稿内容/标题/备注 |
| `akg_draft_process` | **处理并入库**：固定拆解管线 → 原子知识点树；`parent_id` 省略则由 AI 判断顶级 |
| `akg_draft_archive` | 归档（移出活动区，材料保留）|
| `akg_draft_unarchive` | 归档区转回活动区 |
| `akg_draft_delete` | 删除草稿（已入库的知识点不受影响）|

### 阅读统计（R5）
| 工具 | 说明 |
|------|------|
| `akg_record_read` | 记录一次阅读（`durationSec` 为本次停留秒数）；**1 小时冷却**，冷却期内只累加时长不计次数 |

### AI 学生评论（R4）
> 模拟学生向知识点或题目提问/挑刺，由 AI 给出**修改建议**（不自动改 `content`），审核后采纳。
> 学生角色为**预设 5 个**：基础薄弱的小白 / 爱钻牛角尖的同学 / 跳步质疑者 / 爱类比的同学 / 应试型学生。

| 工具 | 说明 |
|------|------|
| `akg_comment_list` | 列评论；`targetType` = `knowledge` / `question`，`targetId` 必填；`status` 可选 `open` / `adopted` / `dismissed` |
| `akg_comment_generate` | **让 AI 挑刺**：对指定对象生成学生评论（每个角色一次独立 LLM 调用）；`count` 可选，上限为预设角色数 5 |
| `akg_comment_add` | 手工添加一条评论（真人社区预留入口）|
| `akg_comment_update` | 改状态（`open` / `adopted` / `dismissed`）或内容 |
| `akg_comment_delete` | 删除单条评论 |

## 对话式知识构建工作流（本系统核心用途）

当用户在对话中**提到一个主题**（如「复合函数泰勒展开」）时：

1. **先查**：`akg_knowledge_tree`（结构）或 `akg_knowledge_skeleton`（扁平全扫），
   看是否已有相关知识点。**不要**用 `akg_list_knowledge` 来查——它带全文正文，
   在这一步纯属浪费上下文。
2. **定位**：已知大概位置就用 `akg_knowledge_tree({filter:"关键词"})` 直接剪枝，
   只拿命中节点和它的祖先链。
2. **判断**：
   - 已有父主题（如「泰勒展开」）→ 把新主题用 `akg_create_knowledge(parent_id=<已有节点>)` **挂为其子节点**。
   - 有相关节点但不确定归属 → 用 `akg_create_knowledge({is_orphan:true, tag_ids:[…]})` **先存为未归档**，
     带上标签（如 #数学 #级数），后续再归位（R10 渐进式建树）。
   - 无相关节点 → 建为顶级或挂到合适位置。
3. **增量补充**：再次提到同一主题时，先查已有子节点，**只补没提过的新知识点**，不重复生成。
4. **可选关联**：用 `akg_create_relation` 建前置/相关/易混关系（前置为有向边）。
5. **可选出题**：用 `akg_create_question` 挂配套题，或 `akg_draw_questions` 抽题练习。

> 注意：`import` 是**批量**拆解（一次一段文本 → 一棵树）；`create_knowledge` 是**单点**增量录入。对话中逐个补充用后者更可控。
>
> **要讲解正文时**用 `akg_knowledge_detail({knowledge_id})` 单点取，而不是回头拉整棵树。

## 缓存区工作流（R1）：先存后处理

当用户**粘贴一大段材料但当下不处理**，或材料**跨学科/格式混乱**时，走缓存区而非直接 import：

1. `akg_draft_create` 存入草稿（原样保留，不做任何加工）。
2. 事后（或用户要求时）`akg_draft_get` 读全文 → 确认要处理的材料。
3. `akg_draft_process` 处理入库——**无需重述拆解规范**，后端已内置固定模型 + 固定 prompt。
4. 需要挂到某主题下时传 `parent_id`；省略则 AI 自行判断顶级。
5. 处理完用 `akg_draft_archive` 归档（材料保留，可 `akg_draft_unarchive` 转回或再次处理）。

> 关键区别：**处理不消耗草稿**（content 保留、状态不变，只记 `processed_at`）；**归档**是独立的第二动作。因此可重复处理、可追溯「这条材料生成过哪些知识点」。

## 讲解生成（通过 HTTP 或 Web）

讲解生成经 `POST /api/knowledge/:id/explain`（不落库）或 `/explain/save`（落库）。
**模板系统**：按 `knowledge_type` 自动选示例骨架（fact/mechanism/derivation/argument/overview），但**模板只是示例**——LLM 可自由增删段、改 key。生成内容含 kp/exp 双层级、`==挖空==`、pitfall。

## 关键约定

1. **后端必须先启动**——`akg_health` 失败先起 server，不要盲目重试。
2. **答题 grade 0-5**：`<3` 答错（间隔重置 1 天），`>=3` 答对（间隔 1→6→16→45…）。
3. **关系两端必须是知识点 ID**（`kn_*`），不能传标签 ID（外键约束）。
4. **删除是软删除**（`deleted_at`），可恢复，之后 detail 返回 404。
5. **新建知识点自动分配永久坐标**（黄金角螺旋 O(n)），不要手工设坐标。
6. **掌握度聚合**：有自身答题记录 = 0.3×自身 + 0.7×子节点加权；无 = 1.0×子节点加权。
7. **知识形态** `knowledge_type`：计算机→`mechanism`，数学→`derivation`，文科→`argument`，常识→`fact`。
8. **拆解粒度**：同一概念的不同视角（定义/记忆法/展开式）**不拆**；并列且可各自成题的子主题才拆。
9. **选择题**：选项存 `options` 数组，`answer` 存选项字母（如 `B` 或 `ABC`）。
10. **跨分支概念用标签**：标签作为虚拟节点连接分散知识点（如 #中值定理 连微分/积分两形式）。
11. 断网时 AI 拆解/出题/讲解不可用（依赖在线 API），但**已有数据读写仍可用**。
12. **缓存区三态**：`active`（活动，待处理）→ 处理（记 `processed_at`，不消耗草稿）→ `archived`（归档，可转回）。删除草稿**不影响**已入库的知识点。

## 排错

| 现象 | 原因 / 处理 |
|------|------|
| 工具返回「后端返回 404」 | 知识点/题目不存在或已软删除 |
| 工具返回「后端返回 500」 | 常见于关系两端传了非知识点 ID（外键）|
| `akg_health` 报错 | 后端未启动 → `pnpm --filter @atomkgraph/server dev` |
| 导入报「超过 200 个原子点」 | 拆分文本后分次导入；缓存区处理同理
| explain 返回 503 | LLM 超时（推理模型慢）；换非推理模型或加超时 |
| `akg_search` 返回 503 | 未配 embedding API key |
| `akg_draft_process` 返回 503 | 同上（拆解依赖 LLM）；草稿内容不受影响，可配好 key 后重试 |
