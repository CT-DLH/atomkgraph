---
name: atomkgraph-mcp
description: 通过 AtomKGraph MCP 工具（akg_*）操作原子知识图谱学习系统——查/建知识点、导入拆解、讲解生成、题库练习与语义搜题、答题、掌握度与复习、语义搜索、历史版本、创作页草稿（写作/发布/拆解/暂存区）。当用户在对话中要求构建/查询知识图谱、知识点、题库、复习、掌握度、暂存未处理材料、把草稿发布为知识点，或进行对话式知识构建（提到某主题、要求拆分/补充知识点）时使用。
---

# AtomKGraph MCP

本地优先的原子知识图谱学习系统。**所有工具经 HTTP API 调后端**（默认 `http://127.0.0.1:3939`），MCP 不直连数据库。

## 前置：后端必须已启动

所有工具都依赖后端。调用前先 `akg_health`；若失败，让用户启动：

```bash
pnpm --filter @atomkgraph/server dev
```

后端地址可用环境变量 `AKG_API_BASE` 覆盖。

## 工具总览（12 个）

工具按**资源域合并**——一个资源一个工具，动作放进必填的 `action` 字段。
这样清单短、不易选错；每个 action 真正需要的字段由该工具描述与报错指明。

| 工具 | 用途 | action |
|------|------|--------|
| `akg_health` | 后端可用性检查 | 无（可传 `{}`）|
| `akg_knowledge` | 知识点**写**：增 / 改 / 移动 / 改挂 / 删 / 批量 / 导入 | `create` `update` `move` `reparent` `delete` `batch` `import` |
| `akg_knowledge_query` | 知识点**读**：结构 / 骨架 / 详情 / 邻域 / 面包屑 / 全量 / feed / 语义搜 / 文献搜 | `tree` `skeleton` `detail` `neighborhood` `path` `list` `feed` `search` `search_references` |
| `akg_knowledge_history` | 知识点历史版本 | `revisions` `rollback` |
| `akg_tag` | 标签 | `create` `tree` |
| `akg_question` | 题库增删改查 | `create` `detail` `update` `delete` `list` `revisions` `rollback` `summary` `search` `similar` `attempts` |
| `akg_quiz` | 练习作答与错题 | `answer` `draw` `wrong_set` |
| `akg_review` | 复习与掌握度 | `answer` `due` `complete` `progress` `weak_points` |
| `akg_relation` | 知识点关系 | `create` `create_many` `update` `delete` `migrate` `auto_link` |
| `akg_draft` | 草稿 / 缓存区 | `create` `list` `get` `update` `process` `publish` `archive` `unarchive` `delete` |
| `akg_comment` | AI 学生评论区 | `list` `generate` `add` `update` `delete` |
| `akg_misc` | 低频维护 | `record_read` `reindex` `reindex_questions` |

> **调用写法**：`{ "tool": "akg_knowledge_query", "action": "tree", "filter": "级数" }`。
> `action` 必填；无参动作（如 `tree`）也**显式传** `action` 与其它参数，别留空参数块。

## 知识库

### 写：`akg_knowledge`

| action | 说明 |
|--------|------|
| `create` | 新建原子知识点（`title` 必填）。`parent_id` 省略 = 顶级；`is_orphan:true` = 未归档孤立点（渐进建树，先进「未归档岛」）；`sort_order` 省略时按 10/20/30… 稀疏分配；`copy_from` 继承学习状态（重建节点时保住复习进度）；`references` 填参考文献数组；`visualizations` 填**自包含 HTML** 交互件（正文下方沙箱展示）；`content_file` 传本地 `.md/.markdown/.txt` **绝对路径**当正文、`visualization_file` 传本地 `.html` 当可视化（各自与对应数组字段二选一，绕开 JSON 转义与长文丢失）。写完回 `md_check`（渲染体检）；同父同名回 `duplicate_warning`（**软提示，不拦截**）。|
| `update` | PATCH 语义：**只改传入字段**，未传的保持原值。空串是合法值（`content:""` = 清空正文）。字段级操作：`tag_ids`+`tag_mode`（`replace`/`add`/`remove`）、`content_append`、`content_search_replace:{old,new,all}`、`before_id`/`after_id` 精确排序、`response_mode:"minimal"` 精简回执（**始终带回 `content_hash`**，供写完自检）。动了正文回 `md_check`。|
| `move` | 移动节点（**整棵子树跟随**，只改一个外键）。`parent_id` 省略 = 不动父节点（只配排序）；显式 `null` = 移到顶层；给 id = 挂过去。成环 / 父节点不存在会被拒。|
| `reparent` | 子树整体改挂。`mode:children_only` = 把直接子节点拍平到新父节点、自身不动（解散一个中间分类）。|
| `delete` | 软删除（直接子节点上提到祖父）。`dry_run:true` 只预检不删；`migrate_relations_to` 先迁关系再删。|
| `batch` | 批量执行多个 op，**逐项返回结果**。支持 `$ref` 引用前序步骤新建出的 id；`update`/`move` op 支持字段级操作；题目 op 用 `question_` 前缀。`response_mode:"minimal"` 省回执，失败项永不裁剪。|
| `import` | 把 Markdown/文本交给 AI 拆解为原子知识点树并入库（单次 ≤200 点）。|

#### 调整树形：不要再用「重建 + 重连」
```jsonc
{ "action": "move", "knowledge_id": "kn_x", "parent_id": "kn_y", "sort_order": 2 }
// 确实要重建（改标题 + 重写正文）时保住学习状态 + 接管旧关系：
{ "action": "create", "title": "新标题", "content": "...", "copy_from": "kn_old" }
{ "action": "delete", "knowledge_id": "kn_old", "migrate_relations_to": "kn_new" }  // 一步到位
```
`move` / `update({parent_id})` 会**校验环路**：挂到自己或自己的子孙下会被拒（400 + `code:"CYCLE"`）。

#### 批量：一次重组一个请求
发 9 个 delete 只会回 1 个结果，无法确认成败；用 `action:"batch"`：
```jsonc
{ "action": "batch", "ops": [
  { "op": "create", "ref": "root", "title": "新分支" },
  { "op": "create", "ref": "a", "title": "子节点A", "parent_id": { "$ref": "root" } },
  { "op": "relation", "source_id": "$a", "target_id": "$b", "relation_type": "related" },
  { "op": "move", "knowledge_id": "kn_old_child", "parent_id": "$a" }
]}
```
返回 `results[]` 与输入**同序**，每项独立标注 `ok`/`error`/`skipped`。`stop_on_error:true` 则遇第一条失败即停。
题目 op 一律带 `question_` 前缀（`create` 建知识点、`question_create` 建题，混读会出事故）。

### 读：`akg_knowledge_query`

| action | 说明 |
|--------|------|
| `tree` | **浏览结构首选**。骨架树，只含标题 / 层级 / 子节点数 / 标签，**不含正文**。`depth`（默认 2，0=不限）/ `children`（默认 20，0=不限）/ `filter`（标题关键词）/ `root_id` / `format`（`text` 默认，更省；`json` 便于程序化）。|
| `skeleton` | 扁平列全图谱（id / 标题 / 父节点 / 标签 / 正文长度），无正文。|
| `detail` | 单点**完整正文（不截断）** + 关联关系 + 标签 + 直接子节点 `{id,title}` + `md_check`。要正文用它。|
| `neighborhood` | 祖先链 + 自身 + 一层子节点（无正文），看「挂在哪个分支、下面挂了什么」。|
| `path` | 到根的面包屑（标题 + id）。|
| `list` | 扁平全量，**含完整正文**（很大，仅在确实要全文时用）；可 `limit`。|
| `feed` | 时间倒序卡片（标题 + 路径 + 摘要 + 标签，无正文）；`limit`/`offset`/`sort`(`recent`/`updated`)/`exclude_orphans`。|
| `search` | 向量语义搜知识点（需 embedding key），每项带 `breadcrumb`。|
| `search_references` | 按**参考文献**字面检索（回答「这篇文献录进来了吗」，与语义 search 不同）。|

#### 上下文预算：浏览 ≠ 阅读
`tree` 默认只给节点名称；完整实体里 95% 以上体积是 `content`，判断「挂到哪里」根本不需要它。

| 想做什么 | 用什么 | 不要用 |
|----------|--------|--------|
| 看图谱结构 | `tree` | `list` |
| 找某主题在哪 | `tree` + `filter` | 全量遍历 |
| 看某节点讲解 | `detail` | 一次拉整棵树 |
| 看某节点上下挂了谁 | `neighborhood` | `path` + `tree` 两次调用 |
| 最近新增/更新了哪些 | `feed` | `list` 自己排序 |

参数：`depth`（默认 2，0=不限）/ `children`（默认 20，0=不限）/ `filter`（只返回命中节点 + 祖先链）/ `root_id` / `format`。
节点后的 `(7)` 是子节点总数，`…` 表示该分支**被截断、还有没列出来的**——看全就加 `depth`/`children` 或对那个节点用 `root_id` 下钻。

### 历史版本：`akg_knowledge_history`
| action | 说明 |
|--------|------|
| `revisions` | 版本列表（最近优先，含快照）。|
| `rollback` | 回滚到指定版本（回滚前先存当前状态）。|

## 标签 / 题目 / 关系

### 标签：`akg_tag`
`action:"create"`（`name` 必填，`parent_tag_id` 可选）；`action:"tree"`（标签树）。

### 题目：`akg_question`
| action | 说明 |
|--------|------|
| `create` | 建题并关联知识点（多对多）。**格式约定**：`content` 只放题干（选项不要写进题干）；`options` 每项只填内容、不带 `A.` 前缀；`answer` 填选项字母（单选 `A` / 多选 `ABC`）或 `对`/`错` 或参考答案。`analyses` = 一题多解，`sub_questions` = 一题多问（此时 `content` 只放公共题干）。写完回 `md_check`。|
| `detail` | 读单题**全字段**——改题前先读（update 是 PATCH，但 `analyses`/`sub_questions`/`options` 都是整体替换）。|
| `update` | PATCH 更新。数组字段支持**逐条手术**（R55，与知识点侧同一套，不必整组重发）：`content_append` / `content_search_replace:{old,new,all}`；`option_search_replace:{id,old,new,all}` / `option_upsert:{index?,text}` / `option_remove:{id}`；`analysis_*`、`sub_question_*` 同形（`id` = 数组**下标**，从 0 起；⚠ options 下标即选项字母 0=A）。每个数组的「整体替换 + 三种逐条操作」互斥，找不到下标/片段回 400（`OPTION_NOT_FOUND` / `SEARCH_NOT_FOUND` / …），绝不静默不动。`analyses`/`sub_questions`/`options` 仍可整体替换。|
| `delete` | 软删除（并清理作答历史 / 评论 / 向量索引）。|
| `list` | 列题。`knowledge_id` + `subtree:true` 递归含子孙节点的题；`source`/`since`/`until` 过滤；`mode:"summary"` 只回定位摘要；`limit` 防刷屏。|
| `revisions` / `rollback` | 某题历史版本与回滚。|
| `summary` | 生成 AI 一句话考点概述。|
| `search` | 向量语义搜题。|
| `similar` | 录入前查重，返回相似题候选。|
| `attempts` | 某题作答历史。|

### 关系：`akg_relation`
| action | 说明 |
|--------|------|
| `create` | 建一条关系（`source_id`+`target_id` 必填）。**方向**：`source→target` 读作「source 是 target 的前置/依据」。`relation_type`：`prerequisite`(前置)/`related`(相关，默认)/`confusable`(易混)。同向同类型幂等。|
| `create_many` | 批量建关系（`relations` 数组，单事务逐项返回）。|
| `update` | 改一条关系（`relation_id` 必填；只改传入字段）。|
| `delete` | 删一条关系（返回被删快照）。|
| `migrate` | 把某节点全部关系改指向另一节点（`from_id`+`to_id`）。|
| `auto_link` | 按语义把某知识点与相近题目自动关联（`knowledge_id`）。|

## 练习 / 复习

### `akg_quiz`
| action | 说明 |
|--------|------|
| `answer` | 对**题目**作答并批改（客观题自动判分 + 更新掌握度；答错进错题集）。需 `question_id`+`answer`。|
| `draw` | 按 `knowledge_ids` 随机抽题；`min_score_rate` 为**得分期望比例下限 0-1**（只抽难度系数 ≥ 该值的题）。|
| `wrong_set` | 错题集。|

### `akg_review`
| action | 说明 |
|--------|------|
| `answer` | 对知识点直接打 SM-2 分：`knowledge_id`+`grade` 0-5。|
| `due` | 到期复习队列。|
| `complete` | 标记某条复习项完成。|
| `progress` | 全库聚合掌握度（0-100）。|
| `weak_points` | 薄弱知识点列表。|

## 草稿 / 缓存区：`akg_draft`
> 暂存**未处理的原始材料**（跨学科、格式混乱皆可），再由固定模型 + 固定拆解规范统一入库。
> **R13 起**：草稿经**发布**或**AI 拆解**产出知识点后即自动归档。

| action | 说明 |
|--------|------|
| `create` | 存草稿（不触发拆解）；`content` 必填，`title` 可选。|
| `list` | 列草稿；`status` = `active`/`archived`，省略为全部。|
| `get` | 读草稿全文（含上次处理结果摘要）——AI 消费材料内容用这个。|
| `update` | 编辑草稿内容/标题/备注。|
| `process` | **AI 拆解并入库**：固定拆解管线 → 原子知识点树；`parent_id` 省略则 AI 判断顶级；`is_orphan:true` 且未指定 `parent_id` 时顶级落入暂存区。成功后草稿自动归档。|
| `publish` | 整篇草稿 → **单个知识点**；`parent_id` 省略/为空 → 落入暂存区；成功后草稿自动归档。|
| `archive` / `unarchive` | 归档 / 转回活动区。|
| `delete` | 删除草稿（已入库的知识点不受影响）。|

## 评论区：`akg_comment`
> 模拟学生向知识点或题目提问/挑刺，由 AI 给出**修改建议**（不自动改 `content`）。预设 5 个学生角色。

`list`（需 `target_type:knowledge|question` + `target_id`）；`generate`（AI 生成挑刺评论，`count` ≤5）；`add`（人工新增）；`update`（采纳 = `status:adopted`）；`delete`（需 `comment_id`）。

## 低频维护：`akg_misc`
`record_read`（记录一次知识点阅读，`knowledge_id`）/ `reindex`（重建全部知识点向量索引）/ `reindex_questions`（重建全部题目向量索引）。

## 对话式知识构建工作流（本系统核心用途）

当用户在对话中**提到一个主题**（如「复合函数泰勒展开」）时：

1. **先查**：`akg_knowledge_query({action:"tree"})` 或 `{action:"skeleton"}`，看是否已有相关知识点。**不要**用 `list` 来查——它带全文正文，纯属浪费上下文。
2. **定位**：已知大概位置就用 `{action:"tree", filter:"关键词"}` 直接剪枝，只拿命中节点和它的祖先链。
3. **判断**：
   - 已有父主题 → 用 `akg_knowledge({action:"create", parent_id:<已有节点>})` **挂为其子节点**。
   - 有相关节点但不确定归属 → `{action:"create", is_orphan:true, tag_ids:[…]}` **先存为未归档**，后续再归位。
   - 无相关节点 → 建为顶级或挂到合适位置。
4. **增量补充**：再次提到同一主题时，先查已有子节点，**只补没提过的新知识点**，不重复生成。
5. **可选关联**：用 `akg_relation({action:"create"})` 建前置/相关/易混关系。
6. **可选出题**：用 `akg_question({action:"create"})` 挂配套题，或 `akg_quiz({action:"draw"})` 抽题练习。

> `import` 是**批量**拆解（一次一段文本 → 一棵树）；`create` 是**单点**增量录入。对话中逐个补充用后者更可控。
> **要讲解正文时**用 `akg_knowledge_query({action:"detail", knowledge_id})` 单点取，而不是回头拉整棵树。

## 创作页工作流（R13）：写作 → 发布 / 拆解 → 归档

当用户**粘贴一大段材料但当下不处理**，或材料**跨学科/格式混乱**时，走草稿区：

1. `akg_draft({action:"create", content})` 存入草稿（原样保留）。
2. 事后（或用户要求时）`{action:"get", draft_id}` 读全文 → 确认要处理的材料。
3. 二选一产出知识点：`{action:"publish"}`（整篇作 1 个知识点）或 `{action:"process"}`（AI 拆解成多个原子点）。
4. 发布/拆解**成功后草稿自动归档**（材料保留，可转回再处理）。

## 关键约定

1. **后端必须先启动**——`akg_health` 失败先起 server，不要盲目重试。
2. **答题 grade 0-5**：`<3` 答错（间隔重置 1 天），`>=3` 答对（间隔 1→6→16→45…）。
3. **关系两端必须是知识点 ID**（`kn_*`），不能传标签 ID（外键约束）。
4. **删除是软删除**（`deleted_at`），可恢复，之后 detail 返回 404。
5. **新建知识点自动分配永久坐标**（黄金角螺旋 O(n)），不要手工设坐标。
6. **掌握度聚合**：有自身答题记录 = 0.3×自身 + 0.7×子节点加权；无 = 1.0×子节点加权。
7. **知识形态 `knowledge_type` 只接受 5 个值**：`mechanism`（机制）/ `derivation`（推导）/ `fact`（事实）/ `argument`（论述）/ `skill`（技能）。省略默认 `fact`；写 `concept`/`theorem` 等其它值会返回 **400**。
8. **拆解粒度**：同一概念的不同视角不拆；并列且可各自成题的子主题才拆。
9. **选择题**：选项存 `options` 数组，`answer` 存选项字母（如 `B` 或 `ABC`）；R23 起服务端会**自动归一**（题型别名收敛 + 题干内嵌选项剥离 + `options` 前缀剥离）。
10. **跨分支概念用标签**：标签作为虚拟节点连接分散知识点。
11. 断网时 AI 拆解/出题/讲解不可用（依赖在线 API），但**已有数据读写仍可用**。
12. **草稿三态**：`active` → 发布/拆解成功（记 `processed_at` 并自动归档）→ `archived`（可转回再处理）。删除草稿**不影响**已入库的知识点。
13. **更新是 PATCH 语义**：只改传入字段，未传的保持原值。空串是合法值；`tag_ids` 单独给时是**整体替换**（`[]` 即清空）；排序用 `before_id`/`after_id`（触发兄弟重排为 10/20/30）。
14. **无参数的工具请显式传参**：`akg_health({})`、`akg_tag({action:"tree"})`、`akg_review({action:"progress"})`。部分 MCP 桥接层对完全没有参数块的调用会漏收。
15. **建关系优先用 `create_many`**：并发发 N 个 `create` 会撞 SQLite 写锁随机失败；批量版是单事务，串行且逐项返回结果。
16. **写入失败不会再「假装成功」**（R21）。`400 EMPTY_UPDATE`（一个可写字段都没有，常见于长 `content` 被桥接层丢弃，请重发或改分段写入）；`500 CONTENT_WRITE_MISMATCH`（没真正落库）。写入类返回值**始终带 `content_hash`**，写完拿它对比确认。
17. **难度系数 `difficulty` 是 0-1 的「得分期望比例」**（R22），**数值越大越简单**。`1`=必会，`0.9`=送分题，`0.6`=默认，`0.3`=难题。抽题过滤用 `draw` 的 `min_score_rate`（**下限**）。
18. **参考文献 `references` 是独立字段，不要拼进 `content`**（R25）。展示时自动附在正文最后并编号，所以只填文献本身、不带序号；更新是**整体替换**（传 `[]` 清空，不传则不动）。
19. **关系方向：source 是 target 的前置/依据**（R26）。建反不会报错，只会让前置链悄悄反向。
20. **`move` 的 `parent_id` 省略 ≠ null**（R26）。省略 = 不动父节点；显式 `null` = 移到顶层。判据是键是否存在。
21. **删除前先 `dry_run`**（R26）：返回 `reparented_children` 与 `affected_relations` 而**不删任何东西**。与 `migrate_relations_to` 互斥。
22. **长正文用 `content_file` 绕开转义**（R26）：本地 `.md/.markdown/.txt` **绝对路径**，文件内容原样入库。四道护栏：非空字符串 / 与 `content` 互斥 / 绝对路径 / 扩展名+存在+≤1MB。
23. **关系建错了就地改，别删节点重建**（R27）：`update` 支持改类型/权重/端点/审核状态；`delete` 返回快照可重建（建关系幂等）。
24. **改关系端点的两类拒绝**：端点不存在/改完自环 → **400**；改完与另一条等价 → **409**（报错点出冲突的 `relation_id`，先删它再改）。翻转方向要**同时**传 `source_id` 与 `target_id`。
25. **判断「某篇文献录没录进来」用 `search_references`，不要用 `search`**（R27）。后者是向量语义搜索，会把主题相近但未引用它的节点也捞出来，假阳性代价是跳过录入、留下缺口。
26. **写完必须看 `md_check`**（R28）。`ok:false` → `errors[]` 里每条有 `kind`/`line`/`message`/`source`（题目还有 `field`），**按 line 改正文再 update 一次，不要忽略**。`kind`：`math-parse`/`math-unclosed`/`fence-unclosed`/`math-table-pipe`。**只报告、不拦截**。表格里的公式别用 `$|x|$`（GFM 会切碎），写 `$\lvert x\rvert$`。
27. **「一题多问」用 `sub_questions`，「一题多解」用 `analyses`——两者正交**（R29）。`content` 只放公共题干；不会从题干自动拆小问，**必须显式传**。判分（R41）：客观小问（`type` 非 `short` 且 `answer` 非空）各自判分，按得分率 `earned/total ≥ 0.6` 判整题对/错；主观小问只记录不计分。作答要**结构化**：`{ "(1)": "-1" }`（键 = 小问显示标号）；非结构化退回「不可判分」而非「全判错」。分值三级回退：小问 `score` → 母题 `full_score` 均分 → 每问 1 分。
28. **获取节点正文默认不截断**。`knowledge_query({action:"detail"})` 返回完整 `content`；`outline` 侧的 `includeContent` 也只是**显式 opt-in**，一旦开启默认给全文。不要依赖任何「自动截断」——被截断的正文会让模型直接丢弃那段。
29. **交互可视化用 `visualizations`，同样不要拼进 `content`**（R53/R54）。每条是一份**自包含 HTML**（`{ id?, title?, html, height?, description? }`，`id` 省略时自动补 `viz-N`），在详情页正文下方的沙箱 `<iframe>` 里跑，可点击可交互；每条有**独立 `id`**（React key 与定位锚点），改一条不影响其他条。**必须完全自包含**：CSS 与 JS 内联，不要引任何 CDN / 外链图片 / 外部字体——沙箱 CSP（`default-src 'none'`）会拦掉一切外部请求，引用了就**静默白屏**（只有控制台看得见）。图片/字体用 `data:`；不要用 `fetch`/`XMLHttpRequest`（`connect-src 'none'`）。单个 ≤256 KB、每节点 ≤5 条，超限条目**整条丢弃**（不截断）。长 HTML 用 `visualization_file` 传本地 `.html` 绝对路径（与 `visualizations` 二选一，护栏同 `content_file`）。改它**不会**动正文与 `content_hash`。
30. **可视化支持逐条 patch（R54）**：不必每次整组重发 `visualizations`（整体替换仍可用，传 `[]` 清空，不传则不动）。三个逐条操作：`visualization_search_replace`（`{id,old,new,all?}` 定位一条，替换其 html 中一处；`old` 找不到回 `SEARCH_NOT_FOUND`）、`visualization_upsert`（`{id?,html,title?,height?,description?}`，命中 id 则只覆盖传入字段，省略 id 则追加一条）、`visualization_remove`（`{id}` 删一条）。**一次只能给一个**：`visualizations` / `visualization_search_replace` / `visualization_upsert` / `visualization_remove` 互斥，冲突回 `VISUALIZATION_OPS_CONFLICT`；id 不存在回 `VISUALIZATION_NOT_FOUND`；追加超 5 条回 `VISUALIZATIONS_LIMIT`。

## 排错

| 现象 | 原因 / 处理 |
|------|------|
| 工具返回「后端返回 404」 | 知识点/题目不存在或已软删除 |
| 工具返回「后端返回 500」 | 常见于关系两端传了非知识点 ID（外键）|
| `action` 报错「必须是 … 之一」 | 该工具的 `action` 值拼错或不在枚举内，核对工具总览 |
| 报错「缺少必填参数」 | 该 action 必填字段没给，按报错补齐 |
| 移动/改父节点返回 400 + `code:"CYCLE"` | 把节点挂到了自己的子孙下 |
| 移动/改父节点返回 400 + `code:"PARENT_NOT_FOUND"` | `parent_id` 不存在；或用字符串 `"null"` / 省略字段代替了真正的 `null` |
| 写入返回 400 + `code:"INVALID_KNOWLEDGE_TYPE"` | `knowledge_type` 不在 5 个枚举内 |
| 写入返回 400 + `code:"SEARCH_NOT_FOUND"` | `content_search_replace.old` 与正文没有精确匹配，先 `detail` 取原文核对 |
| 写入返回 400 + `code:"TAG_MODE_NEEDS_TAG_IDS"` | 用了 `tag_mode:"add"|"remove"` 却没同时给 `tag_ids` |
| 写入返回 400 + `code:"CONTENT_OPS_CONFLICT"` | `content`/`content_append`/`content_search_replace` 同时给了多个 |
| 写入返回 400 + `code:"EMPTY_UPDATE"` | 没有任何可写字段——多半是长 `content` 被桥接层丢了。重发或分段写入 |
| `content_file` 报「必须是绝对路径」 | Windows 上 `/tmp/x.md` 判假（要带盘符），用 `D:\notes\chapter.md` |
| `content_file` 报「与 content 互斥」 | 两个都给了，二选一 |
| 改关系返回 **409** | 改完与另一条等价，先删冲突那条再改 |
| 改关系返回 400「没有任何可更新字段」| 传入值与现状完全相同 |
| `search_references` 搜不到，但记得录过 | 写法不一致，改用更短的连续片段再试 |
| 写入返回 500 + `code:"CONTENT_WRITE_MISMATCH"` | 没真正落库，重试；反复出现说明写入路径故障 |
| 批量返回 207 | 有部分 op 失败——看 `results[]` 各条 `error`，成功的已生效 |
| 并发建关系随机报 SQLITE_BUSY | 改用 `create_many` 批量版 |
| 重建节点后复习进度归零 | 创建时传 `copy_from:"<旧节点id>"` |
| `akg_health` 报错 | 后端未启动 → `pnpm --filter @atomkgraph/server dev` |
| **客户端一个工具都看不到** | MCP **服务进程启动失败**。先跑 `node apps/mcp/verify-protocol.mjs` |
| 写完页面显示红色报错 / 原样吐出 `$$` | 看 `md_check.errors[]` 按 `line` 定位改正文 |
| 建完大题 `sub_questions` 是空的 | ① 字段名拼错；② 每项 `content` 为空被丢弃；③ 传的是字符串不是数组 |
| 改一个小问，其它小问全没了 | `sub_questions` 是**整体替换**，先 `detail` 取全部再传回完整数组 |

## 自检脚本（改完 MCP 代码务必跑）

| 脚本 | 覆盖 | 何时跑 |
|------|------|--------|
| `node apps/mcp/verify-protocol.mjs` | **协议层**：服务能否启动、工具清单完整性、零参工具逐个调通、`akg_knowledge(action:batch)` 的 `$ref` 跨步引用、进程存活 + stderr 干净 | **任何**对 `apps/mcp/src/` 的改动之后 |
| `npx tsx apps/mcp/verify-agent-parity.mjs` | **工具面 parity**：侧边对话（`packages/core` 的 ChatService）与 MCP 的名称 / 描述 / 参数 schema / `write` 标记逐字相同；`api.ts` 的每个 HTTP 调用点在 `routes.ts` 都有路由；core 侧没有第二份工具定义；`[8]` 段把 `app.inject` 传输接到同一份目录上**真跑一遍**（建点 / 读树 / 读全文 + `md_check` / 建题 / 建关系 / 404 透传），证明不只是字面相同而是同一条链路 | **任何**对工具目录（`packages/shared/src/agent/`）、`routes.ts` 或 `chat-service.ts` 的改动之后 |
| `pnpm run typecheck` | 类型：覆盖 `apps/{web,server,mcp,cli}` | 提交前 |

> ⚠️ `apps/mcp/src/server.ts` 由 `tsx` 在**运行期转译**。它一旦有语法错误，服务进程直接退出、客户端工具清单为空——而 `tsc` 未必覆盖到。所以对 MCP 源码的任何改动，都不能只看 `tsc`，必须跑 `verify-protocol.mjs`。
