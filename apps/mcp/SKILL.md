---
name: atomkgraph-mcp
description: 通过 AtomKGraph MCP 工具（akg_*）操作原子知识图谱学习系统——查/建知识点、导入拆解、讲解生成、题库练习、答题、掌握度与复习、语义搜索、历史版本。当用户在对话中要求构建/查询知识图谱、知识点、题库、复习、掌握度，或进行对话式知识构建（提到某主题、要求拆分/补充知识点）时使用。
---

# AtomKGraph MCP

本地优先的原子知识图谱学习系统。**所有工具经 HTTP API 调后端**（默认 `http://127.0.0.1:3939`），MCP 不直连数据库。

## 前置：后端必须已启动

所有工具都依赖后端。调用前先 `akg_health`；若失败，让用户启动：

```bash
pnpm --filter @atomkgraph/server dev
```

后端地址可用环境变量 `AKG_API_BASE` 覆盖。

## 工具速查（25 个）

### 知识库
| 工具 | 说明 |
|------|------|
| `akg_health` | 后端可用性检查 |
| `akg_create_knowledge` | 新建知识点（**自动分配图谱固定坐标**）；`parent_id` 省略为顶级 |
| `akg_import_knowledge` | 导入 Markdown/文本，AI 拆解为原子知识点树入库（单次 ≤200 点）|
| `akg_list_knowledge` | 全部知识点（扁平）|
| `akg_knowledge_tree` | 树视图（可指定 rootId）|
| `akg_knowledge_detail` | 单点详情（含关联与标签）|
| `akg_knowledge_path` | 面包屑（到根的路径）|
| `akg_update_knowledge` | 更新字段（自动累加 edit_count）；支持 `tag_ids` |
| `akg_delete_knowledge` | 软删除（可恢复）|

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

## 对话式知识构建工作流（本系统核心用途）

当用户在对话中**提到一个主题**（如「复合函数泰勒展开」）时：

1. **先查**：`akg_knowledge_tree` 或 `akg_list_knowledge`，看是否已有相关知识点。
2. **判断**：
   - 已有父主题（如「泰勒展开」）→ 把新主题用 `akg_create_knowledge(parent_id=<已有节点>)` **挂为其子节点**。
   - 无相关节点 → 建为顶级或挂到合适位置。
3. **增量补充**：再次提到同一主题时，先查已有子节点，**只补没提过的新知识点**，不重复生成。
4. **可选关联**：用 `akg_create_relation` 建前置/相关/易混关系（前置为有向边）。
5. **可选出题**：用 `akg_create_question` 挂配套题，或 `akg_draw_questions` 抽题练习。

> 注意：`import` 是**批量**拆解（一次一段文本 → 一棵树）；`create_knowledge` 是**单点**增量录入。对话中逐个补充用后者更可控。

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

## 排错

| 现象 | 原因 / 处理 |
|------|------|
| 工具返回「后端返回 404」 | 知识点/题目不存在或已软删除 |
| 工具返回「后端返回 500」 | 常见于关系两端传了非知识点 ID（外键）|
| `akg_health` 报错 | 后端未启动 → `pnpm --filter @atomkgraph/server dev` |
| 导入报「超过 200 个原子点」 | 拆分文本后分次导入 |
| explain 返回 503 | LLM 超时（推理模型慢）；换非推理模型或加超时 |
| `akg_search` 返回 503 | 未配 embedding API key |
