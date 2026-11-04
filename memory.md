# AtomKGraph 项目记忆

> 项目根：`D:/work/project/knowledge_map/atomkgraph`
> 唯一事实源：`AtomKGraph项目计划书.md`（v1.0，已同步实现现状，见其第九章）
> 本文件为增量项目记忆，跨对话读取；有较大改动时更新。

---

## 一、当前进度总览

| 阶段 | 状态 | 说明 |
|------|------|------|
| Phase 0 验证 | ✅ 完成 | 见 `Phase0-验证报告.md`，git `b8f3230`。P1 渲染 95.7fps、P2 SM-2 6/6 达标；**P0 AI 拆解质量仍未用真实 LLM 验证**（见下方待办）|
| **Phase 1 最小闭环** | ✅ **完成** | 数据层 + 服务层 + HTTP API + MCP + CLI + Web 全部落地并验证 |
| Phase 2 图谱与题库 | ✅ 完成 | 图谱引擎 + 题库 + 掌握度 + Web 集成 |
| Phase 3 复习/仪表盘/向量 | ✅ 完成 | 复习提醒 + 仪表盘 + sqlite-vec 向量检索（**已用 NVIDIA embedding 真实验证**）|
| Phase 4 进阶 | 🔶 部分 | ✅ 导入导出 + i18n；⬜ PDF/Word/飞书解析（长期重活）、多人协作预留 |
| R1 缓存区（草稿区） | ✅ 完成 | draft 表 + DraftService + HTTP/MCP/Web；测试 11/11 + 端到端 9/9 |
| R6 题库向量索引 + 关联表 | ✅ 完成 | 关联表 + 题库向量 + 自动关联；回归 10 套件全绿 |

**唯一遗留阻塞**：Phase 0 的 P0（AI 拆解质量）需配 **LLM key** 才能验证——这是当前唯一未验证项。其余（含 Phase 3 语义检索）均已用真实 API 验证通过。

---

## 二、Phase 1 已完成（2026-09-19）

### 1. 数据层 `packages/core/src/db/`
`schema.ts`（`SCHEMA_VERSION=2`：8 张实体表 + meta，含 Phase 4 新增 `review_history` 复习轨迹表）、`connection.ts`（WAL + 外键 + **加载 sqlite-vec 扩展**）、`util.ts`

### 2. Repository 层 `packages/core/src/repositories/`（6 个）
`knowledge-repo`（含 `updateSM2`）、`tag-repo`（`findAncestors`、删除上提）、`question-repo`（`findByKnowledge`）、`relation-repo`（**幂等** create）、`learning-repo`（LearningRecord + ReviewQueue）

### 3. 领域服务层 `packages/core/src/services/`（唯一业务实现处）
- **KnowledgeService**：`create`（自动调 layout 分配固定坐标）/`tree`/`pathToRoot`/`detail`/`update`/`remove`
- **ReviewService**：`deriveMastery`/`recordAnswer`/`dueReviews`/`completeReview`/`aggregateProgress`/`weakPoints`

### 4. 接口层
- **`apps/server/`（Fastify HTTP API）**：`app.ts` 工厂 + `index.ts` 入口（默认 `127.0.0.1:3939`，`AKG_DB_PATH` 覆盖库路径）+ `routes.ts` 薄路由。端点：`/health`、`/api/knowledge*`、`/api/tags*`、`/api/questions`、`/api/relations`、`/api/review/*`、`/api/progress`、`/api/weak-points`
- **`apps/mcp/`（MCP Server）**：`client.ts` HTTP 薄封装（`AKG_API_BASE`）+ `server.ts`（低层 Server API，**17 个 `akg_*` 工具**）+ `index.ts` stdio 入口。**不直连 DB**
- **`apps/web/`（React + Vite）**：`api.ts`（Vite 代理 `/api` → 3939）、`App.tsx`（知识树 + 详情侧栏 + 快速答题）、`styles.css`。`npm run dev` 起 5173

### 5. 验证脚本（全部通过）
| 脚本 | 结果 |
|------|------|
| `scripts/test-db.ts` | 7/7 |
| `scripts/test-repos.ts` | 6/6 |
| `scripts/test-services.ts` | 9/9 |
| `scripts/test-server.ts` | 14/14（app.inject 免端口） |
| `apps/mcp/test-mcp.ts` | 11/11（真实 HTTP + InMemoryTransport） |
| `apps/web` | `tsc --noEmit` 通过；`vite build` 通过 |

> 后续阶段新增测试脚本：`test-import`(6/6)、`test-quiz`(10/10)、`test-mastery`(7/7)、`test-graph-engine`(8/8)、`test-search`(mock 4/4)、`test-chunking`、`test-export`(5/5)、`test-cli`(11/11)。根级 `tsc -b` 全通过。

---

## 三、待办

1. **Phase 0 欠账（唯一阻塞项）**：配 API key 跑 2 章真实教材验证拆解质量（管线已就绪，代码可跑 mock）
2. ✅ Phase 2 完成（2A 题库 + 2B 掌握度 + 2C 图谱引擎 + 2D Web 集成）
   - 2A 题库：quiz.ts + QuizService + /api/quiz/* + MCP 3 工具 + CLI 3 命令
   - 2B 掌握度：难度加权正确率(50%) + SM-2(30%) + 学习投入(20%)；修复题库答题路径的掌握度统计
   - 2C 图谱引擎：packages/graph-engine（types/viewport/lod/status/build，框架无关纯逻辑）
   - 2D Web：GraphView（Canvas + 视口/裁剪/LOD）+ /api/graph 端点 + 视图切换
   - 附加：暗黑主题（CSS 变量 + data-theme，localStorage 持久化，跟随系统偏好）；修复 Markdown 行内公式（nonStandard:true）
3. ✅ Phase 3 完成：
   - 3A 仪表盘：StatsService + /api/dashboard + Dashboard 组件（统计卡/掌握度分布/章节进度）
   - 3B 复习提醒：ReviewPanel 组件（到期队列 + 完成标记 + 点击跳转）+ api.dueReviews/completeReview
   - 3C 向量检索：sqlite-vec + SearchService + llm/embedding.ts + HTTP /api/search、/api/search/reindex + MCP `akg_search`/`akg_reindex` + CLI `search`/`reindex`。**已配 NVIDIA embedding 真实验证**（见 Phase 3 专节）

## 三.1、Phase 3 完成（2026-09-19/20）

- **3A 仪表盘**：`StatsService.dashboard()`（总时长/知识点计数/掌握度分布直方图/各顶层节点进度）+ `GET /api/dashboard` + Web `Dashboard` 组件 + 「仪表盘」视图
- **3B 复习提醒**：Web `ReviewPanel`（到期队列 + 完成标记 + 点击跳转知识点）+ `api.dueReviews/completeReview`。系统级通知待 Electron 打包后做
- **3C 向量检索**：
  - `connection.ts` 加载 sqlite-vec 扩展（v0.1.9，失败降级）
  - `SearchService`（索引/检索/重建；embedding 依赖注入便于 mock 测试）
  - `llm/embedding.ts`（在线 API 客户端，支持 dashscope/openai/**nvidia**）
  - HTTP `/api/search`、`/api/search/reindex`；MCP `akg_search`/`akg_reindex`；CLI `search`/`reindex`
  - **NVIDIA embedding 已配置并验证**：`nvidia/nemotron-3-embed-1b`（2048 维），`/api/search/reindex` 成功索引、语义检索排序正确
  - **关键修复**：embedding 需区分 query/passage 输入类型（NVIDIA 传 `input_type`）——修复前查询/文档区分度仅 0.07，修复后 0.33，检索命中首位

## 三.2、Phase 4 完成（轻量项，2026-09-20）

- **导入导出**：`ExportService`（`exportJson` 全库 bundle / `exportTreeMarkdown` 含题目 / `importJson` 幂等恢复）+ HTTP `/api/export/json`、`/api/export/markdown`、`/api/import/json`。测试 test-export 5/5（往返一致 + 幂等）
- **i18n**：`apps/web/src/i18n.ts`（zh/en 字典 + `t()` 占位替换 + localStorage 持久化 + `html lang`）；App 加语言切换按钮
- **标签多学科**：Phase 1 的 `tag-repo`（分层标签树 + `findAncestors`）已具备。**Web 标签 UI 已补齐**（见三.4）
- **未做**：PDF/Word/飞书解析（计划书列为 2-4 周长期维护负担，待实际需求时做）；多人协作接口预留

## 三.6、知识点历史版本（2026-09-20）

`knowledge_revision` 表此前只有 DDL 无读写逻辑，本次补全：

- **类型**：`shared/types.ts` 新增 `KnowledgeRevision`
- **Repository**：`repositories/revision-repo.ts`（`create` 存快照 / `findByKnowledge` 最近优先 / `findById` / `parseSnapshot` / `countByKnowledge`）
- **Service**：`KnowledgeService.update` 更新前自动存旧快照（note=`edit #N`）；新增 `listRevisions` / `rollback`（回滚前先存当前状态，可再回滚回来）
- **HTTP**：`GET /api/knowledge/:id/revisions`、`POST /api/knowledge/:id/rollback/:revisionId`
- **MCP**：`akg_knowledge_revisions`、`akg_rollback_knowledge`（共 25 工具）
- **Web**：`RevisionPanel.tsx` + App 详情「历史版本」按钮，可查看/回滚
- **测试**：`scripts/test-revision.ts` 8/8

注意：`KnowledgeService` 私有字段 `this.revisions` 与查询方法同名会冲突，方法命名为 `listRevisions`。

## 三.4、Web 标签 UI 补齐（2026-09-20）

此前标签仅后端全链路可用（schema/tag-repo/HTTP/MCP/CLI），前端无任何标签 UI。本次补齐：

- **`api.ts`**：`TagTreeNode` 类型；`tagTree`/`tagList`/`createTag`/`tagPath` 方法；`updateKnowledge` 与 `detail` 支持/返回 `tag_ids`/`Tag[]`
- **`components/TagPanel.tsx`**（新建）：分层标签树展示 + 新建标签（可挂到选中标签下，回车提交）
- **`KnowledgeEditor.tsx`**：新增标签多选（checkbox chip），保存时随 `tag_ids` 提交
- **`App.tsx`**：新增「标签」视图（`mode='tags'`）；`reload` 并行加载 `tagList`；详情区展示知识点标签 chip
- **`i18n.ts`**：新增 `view.tags`（标签/Tags）
- **`styles.css`**：标签面板/树/chip/picker 样式

验证：`tsc --noEmit` 通过、`vite build` 通过（50 modules）。

## 三.3、参考开源项目优化（2026-09-20）

对照克隆的参考项目做的两项增强：

- **#1 向量分块（参考 atomic chunking.rs）**：新增 `core/chunking.ts`（Markdown 感知分块：代码块完整、标题作边界、句子级切分、块间重叠）；`SearchService` 改为 **chunk 级索引**（一个知识点 → 多向量，检索时按知识点去重取最近距离）。避免长文整体 embed 语义被平均化
- **#2 review_history（参考 knowledge-graph-mcp）**：schema 升 v2 新增 `review_history` 表（quality + mastery_before/after + misconception_detected + notes）；`ReviewHistoryRepository`；`ReviewService.recordAnswer` 记录每次复习的掌握度前后值

## 三.5、Phase 1 完善（2026-09-19 第二轮）

- **结构修复**：删除 `knowledge-repo.ts` 重复 `updateSM2`；`contentHash` 统一由 `db/util.ts` 提供（32 位 + 空白归一化），`mastery.ts` 改为 re-export
- **导入构建（模块1）**：拆解 prompt + LLM 客户端提升至 `core/src/llm/`（权威版本，scripts/lib 改为 re-export）；新增 `ImportService`（SplitFn 依赖注入，生产用 LLM、测试用 mock）；HTTP `POST /api/import`（>200 点返回 413）；MCP 新增 `akg_import_knowledge`（共 18 工具）；CLI 新增 `akg import <file.md>`
- **讲解渲染（模块3）**：Web 新增 `MarkdownView` 组件（marked + marked-katex-extension），支持 LaTeX 公式/代码块/表格/图片；`styles.css` 补 Markdown 样式
- **Web 导入入口（模块1 闭环）**：Web 新增 `ImportPanel` 组件（textarea 贴文本 → 调 `/api/import` → 刷新树）；`api.ts` 加 `importKnowledge`；侧栏加「导入/对话构建」切换按钮；样式补 `.import-panel`。至此 Phase 1「对话式构建」在 Web/CLI/MCP 三入口全部打通
- **类型修复**：`packages/core` 补 `@types/better-sqlite3`，根级 `tsc -b` 首次通过
- **新增测试**：`scripts/test-import.ts`（6/6）

---

## 四、关键技术约定（不可随意改）

- `packages/core` 是**唯一业务实现处**；Web/CLI/HTTP API/MCP/Skill 均为**薄客户端**，不直连数据库。CLI 与 MCP 经 **HTTP API** 调后端，确保 SQLite 只有 server 一个写入进程。
- `mastery`/`status` 非存储字段，由 SM-2 参数 + 答题记录派生。
- 知识库与题库两库分离，多对多通过 relation / relate_knowledge_ids 打通。
- 固定位置增量布局：创建时分配 pos_x/pos_y 永久保持，pos_pinned 时不覆盖。
- 掌握度聚合：有自身答题记录 = 0.3×自身 + 0.7×子节点加权；无 = 1.0×子节点加权。
- AI 功能依赖在线 API，不做本地降级。
- 技术栈：React+Vite+TS / Node+TS / better-sqlite3+sqlite-vec / WebGL / @modelcontextprotocol/sdk。
- **.env 加载**：`apps/server/src/index.ts` 用 Node 内置 `process.loadEnvFile` 加载项目根 `.env`（无 key 时向量检索优雅降级）。
- **DB 路径基于文件位置**：`index.ts` 用 `import.meta.url` 解析到 `apps/server/data/atomkgraph.db`，不依赖 cwd（曾出现从根目录启动误连空库）。
- **embedding query/passage**：`EmbeddingFn(text, role?)`；索引用 passage、检索用 query。NVIDIA 需 `input_type` 参数才能正确区分。
- **MCP 现 36 个工具**（原 17，Phase 2/3/4 加题库/图谱/导入/搜索/历史版本；R6 加题库语义搜题/重建/自动关联；R1 加草稿区 8 个）。
- **MCP `akg_update_knowledge` 支持 `tag_ids`**（schema 已声明；client 为 Record 透传，后端 PATCH 整体转发）。
- **MCP 接入**：`apps/mcp/mcp_config.json`（客户端配置）+ `apps/mcp/SKILL.md`（工具速查 + 对话式构建工作流）。CLI 侧 `apps/cli/SKILL.md` 已同步至实际命令。

---

## 五、环境与工具备忘

- Node v24.14.1 / pnpm 11.12.0 / 分支 `main`
- `pnpm-workspace.yaml` 必须含 `onlyBuiltDependencies: [better-sqlite3, esbuild]`
- 跑测试：`npx tsx scripts/test-xxx.ts`
- **某些会话无 `shell_exec`**：须用 `ax__execute_command` 的 `command` 字符串模式（`shell:true`）；其 argv 模式报 `spawn npx ENOENT`
- `ax__file_operation` 写文件会重复回显但成功；`ax__file_edit` 需 old_string 精确匹配，**同文件勿并发多 edit**；`ax__file_search` 报 `DEFAULT_IGNORE is not defined`（该工具不可用，改用 findstr 或直接读文件）
- 启动顺序：先 `pnpm --filter @atomkgraph/server dev`，再 `pnpm --filter @atomkgraph/web dev`，MCP 用 `AKG_API_BASE` 指向 server
- Windows 下 sqlite 文件句柄释放有延迟，测试脚本清理临时目录可能 EPERM（无害）

---

## 六、变更日志

- 2026-09-19：Phase 0 完成（git b8f3230）
- 2026-09-19：Phase 1 — pnpm 配置修正；db 层 + KnowledgeRepository（7/7）
- 2026-09-19：Phase 1 — 6 个 Repository（6/6）；KnowledgeService + ReviewService（9/9）；Repository 增 updateSM2
- 2026-09-19：Phase 1 — apps/server Fastify HTTP API（14/14）
- 2026-09-19：Phase 1 — apps/mcp MCP Server（17 工具，11/11）
- 2026-09-19：Phase 1 完成 — apps/web React+Vite 知识树视图（tsc + vite build 通过）
- 2026-09-19：Phase 2 — 题库（quiz/QuizService）、掌握度增强、graph-engine、GraphView
- 2026-09-19：Phase 2 — 暗黑主题、题目卡片、手动编辑、Markdown 公式修复
- 2026-09-19：Phase 3 — StatsService/Dashboard、ReviewPanel、sqlite-vec + SearchService
- 2026-09-19：Phase 4 — ExportService（导入导出）、i18n（zh/en）
- 2026-09-19：Web 知识点 + 题目手动编辑；CLI SKILL.md 同步；MCP skill + 接入配置
- 2026-09-20：向量分块检索 + review_history 复习轨迹（参考开源项目）
- 2026-09-20：修复 DB 路径（基于文件位置，防 cwd 连错库）
- 2026-09-20：NVIDIA embedding 接入 + server 加载 .env；修复 query/passage 输入类型（检索质量关键修复）
- 2026-09-20：Web 标签 UI 补齐（TagPanel + 编辑器标签多选 + 标签视图 + 详情标签展示）
- 2026-09-20：MCP akg_update_knowledge 补 tag_ids schema
- 2026-09-20：知识点历史版本补全（RevisionRepository + update 自动快照 + rollback + HTTP/MCP/Web + test 8/8）
- 2026-09-20：接入 nvidia/nemotron-3.5-lightning-30b-a3b 作 LLM（client 加 nvidia provider；与 embedding 同 key）；新增讲解生成（explain-prompt + ExplainService + /api/knowledge/:id/explain[/save]）；真实 API 测试 85s 生成 477 字讲解落库成功
- 2026-09-20：修复 LaTeX 转义（normalizeLatex 把双反斜杠命令收敛为单；prompt 明确要求；test-latex 8/8）。注意：nemotron 是推理模型，会先输出 reasoning_content，需给足 max_tokens（4096）
- 2026-09-20：计划书升 v0.8——补充主线-支线规则（连通子图最长前置链=主线，无需新字段）、前置仅展示不阻塞、分层下钻（初始只显示最高层节点逐级展开）、分层原子化（粒度随下钻层级而定）、易混归属主线节点；参考 Understand-Anything 补 10.4b + 模块2「学习路径实现」小节
- 2026-09-21：**讲解模板系统**——`llm/explain-templates.ts`（5 个示例模板 fact/mechanism/derivation/argument/overview；`pickTemplate` 按 knowledge_type + 是否有子节点自动选；`renderTemplateHint` 渲染）。**模板只是示例**：required 是建议，prompt 明确允许 AI 自由增删段/改标题/另起 key。ExplainService 自动选模板注入。test-templates 12/12。**模板 key 已验证生效**：PCB 节点生成 1363 字，LLM 按 what/features/distinguish/example 四段组织（用了加粗而非 ## 标题）。⚠️ nemotron 推理模型慢（58-89s）且偶发乱码，不适合交互式讲解生成，建议换非推理模型
- 2026-09-21：拆分「模块二：进程的五大特征与PCB结构」→ 父节点改概述 + 两子节点「进程的五大特征」「PCB 进程控制块」；两子节点手写讲解（758/938 字，含 kp/exp + 挖空 + pitfall + 分段标题，体现 fact 模板 key 结构）
- 2026-09-22：**SKILL 文档更新**——`apps/mcp/SKILL.md` 升至 25 工具（补语义检索/历史版本/讲解生成/选择题字段）；`apps/cli/SKILL.md` 补 search/reindex；两个 skill 注册进桥接层技能库（`~/AxLocalOps/skills/`）：atomkgraph-mcp、atomkgraph-cli
- 2026-09-22：**刷新后保留界面状态**——App.tsx 加 `akg-ui-state` localStorage 持久化（mode/selectedId/readMode/showTagLayer/showHistory/showImport）；首屏树加载后按持久化的 selectedId 用 `api.detail` 恢复选中；树节点加 effect：选中项在本子树内时自动展开路径
- 2026-09-22：**修复选择题选项不展示**——历史导入的题目（ExamPass）类型名为 `choice`/`single_choice`（非标准 `single`/`multiple`），且**选项内嵌在 content 里**（`A. xxx\nB. xxx`），options 字段为空。QuestionPanel 加：① `normalizeType()` 类型归一（choice→single 等）；② `splitInlineOptions()` 从题干兜底解析选项（支持 A./A、/(A) 等，≥2 项才解析）；③ 展示与作答用解析后的 stem+opts。test 7/7。答案存选项字母（B/C），判分链路验证通过
- 2026-09-21：SiliconFlow API 可用（98 模型，Qwen/Qwen3.5-4B 存在），但 Qwen3 系列默认输出 reasoning_content，实测仍 ~100s，未采用
- 2026-09-21：**翻卡模式**——MarkdownView 加 `mode='flip'`：整块遮罩显示「点击查看讲解」，点击揭示、工具栏「收回」。App 模式按钮改为三态循环（阅读→自测→翻卡）。浏览器验证通过
- 2026-09-21：**讲解挖空闪卡（cloze）**——MarkdownView 加 marked 行内扩展：`==内容==` / `==内容|提示==` → `<span class="cloze">`；新增 `mode='read'|'cloze'` prop（阅读=高亮，自测=隐藏内容显示为可点击空）。App 详情加「自测模式/阅读模式」切换 + 全部显示/隐藏工具栏。CSS `.markdown.mode-cloze .cloze`。**讲解 prompt 加 `==...==` 挖空约定**（新讲解自动带挖空）。浏览器验证：5 挖空+1 提示渲染正确，自测切换/点击揭示生效
- 2026-09-21：**选择题选项独立化**——question 加 `options`（JSON 数组，schema v4 + 幂等迁移）；repo/HTTP/MCP schema 透传；Web QuestionPanel：选择题渲染为**可点击选项按钮**（A/B/C… 字母圆标、选中高亮、单选/多选），编辑区选项每行一个。判分仍用选项字母（answer='B'）。验证：创建+答对/答错判分正确
- 2026-09-21：**题库扩展 diagnosis_hint + pitfall**（借鉴 ExamPass）——question 表加两列（错因预判/易错点），schema v3 + connection.ts 幂等 ALTER 迁移（老库自动补列）；repo/HTTP/MCP schema/Web QuestionPanel（编辑+展示：答错显示诊断、解析区显示易错）全链路透传。验证：create+readback 一致。**kp/exp 双层级渲染**——CSS `.markdown .kp/.exp/.pitfall` + explain-prompt 约定 LLM 用 `<span class="kp">`/`<span class="exp">`/`<p class="pitfall">` 输出（marked 默认保留内联 HTML）
- 2026-09-20：**本地图床**（计划书 8B）——server 加 `@fastify/multipart`+`@fastify/static`：`POST /api/upload-image`（限 10MB，图片 MIME）+ `GET /api/assets/*` 静态托管；存 `apps/server/data/assets/`。Web 编辑器加「插入图片」按钮（上传后光标处插 `![](url)`）。验证：上传 200 → 访问 200 image/png。**注**：Markdown 图片直接引用 `/api/assets/xxx` 即可（开发时 Vite 代理 /api 到 3939）
- 2026-09-20：计划书升 v0.9——模块2 补「多骨架视图（动态树切换，规划中）」：学科/概念/路径三种骨架可切换（buildTree 参数化，数据零改动）；红线=聚合仅走学科骨架、互斥切换不并存；8C 补跨分支概念 + 多骨架两条；memory 头部版本号同步 v0.9
- 2026-09-20：**标签虚拟节点（跨分支概念）**——`graph-engine/build-with-tags.ts` 的 `buildGraphWithTags`：把标签合成虚拟节点（id 前缀 `tag:`，kind='tag'），坐标取成员质心、掌握度取成员均值，新增 `tagged` 边（标签→知识点）与可选 `parent` 边（标签树层级）。HTTP `/api/graph?withTags=1`；Web 图谱加「显示标签层」开关，虚拟节点渲染为金色菱形。验证：`#中值定理` 同时连「中值定理」（微分）与「积分中值定理」（积分）——**两个子树通过标签桥接**。test-tag-vnodes 12/12。类型：GraphNode 加 `kind`，GraphEdge 扩 `dual/tagged/parent`
- 2026-09-20：学习路径 API + Web PathFinder——HTTP `/api/mainline/:id`（某父节点下子节点主线，返回 nodeIds/edges/length/chain）、`/api/path?from&to`（BFS 最短依赖路径）；Web 新增「路径」视图（`PathFinder.tsx`：起点/终点下拉 → 带序号路径列表，点击跳转）。验证：`四则运算` 主线=加法→乘法→除法（减法正确排除）
- 2026-09-20：graph-engine path.ts 最终版——`topoSortPrerequisite`（Kahn 拓扑）+ `computeMainline`（关键路径子图，支持**平行主线**）+ `mainlineToChain`（取单链）+ `shortestPath`（BFS）。平局=平行主线（最长链并集，O(V+E) 不枚举）。test-path 24/24。环上节点优雅降级（排除出主线）
- 2026-09-20：图谱补全微积分前置知识链（后续修正：新建「数学」顶级根，微积分挂其下；前置知识不再用单一聚合节点，而是直接展开为 逻辑与集合/数系/运算/初等代数/函数/坐标几何与三角；其中「运算」再展开 四则/乘方开方/指数对数/极限运算/求导运算/积分运算）（新增"微积分"根 + 4 分支 + 22 节点；原 3 顶级迁移其下；8 条 prerequisite 边）。脚本 `scripts/seed-calculus.mjs`，备份 `scripts/backup-before-calculus.json`。图谱 17→42 节点。后续修正：二重/三重积分改挂「积分」下（原挂微积分根）
- 2026-09-22：**计划书升 v1.0**——新增「九、实现现状对比」章节（偏离项 4 / 新增功能 14 / 规模指标 / 遗留待办）；技术架构标注图谱渲染实际为 Canvas 2D；里程碑补状态列；8A 待确认项中 embedding/LLM 模型标记已定（NVIDIA）。memory 头部版本号同步 v1.0
- 2026-09-22：**计划书拆分到 docs/**（commit 6372559）——原单文件 440 行内容过多且编号错乱（两个「九」、8B 表格被 9.4 截断、8C 错位）。按主题拆成 13 个文件（01-概述…13-功能需求），原文件改为 47 行索引页。顺手修复 8B/8C 错位
- 2026-09-22：**待办想法整理为规范需求**（commit 6180c85）——`13-待办想法.md` 重写为 `13-功能需求.md`，六个需求（R1–R6）各含目标/已定决策/待定细节/影响范围/优先级
- 2026-09-23：**R2 侧边栏 + shadcn/ui（核心完成，commit 7ccf3c8）**——引入 Tailwind v4 + shadcn/ui：`cn` 工具、Button（6 variant）、Tooltip、Input、Textarea、Badge；主题用 `@theme inline` 把 shadcn token 映射到现有 CSS 变量（浅/暗双套，单一主题系统）。**侧边栏抽出为 `Sidebar.tsx`**：折叠（图标态 + tooltip）+ 拖拽调宽（240–640px），均 localStorage 持久化。细滚动条样式。删除 `.sidebar/.sidebar-header/.theme-toggle/.header-btns` 死代码。App.tsx 改用 `<Sidebar>`，删内联 TreeNodeView。浏览器实测折叠/持久化/调宽/主题 token 全部通过
- 2026-09-23：**R2 续 — TagPanel + QuestionPanel 迁移 shadcn（未提交，待用户验证）**——两组件从手写 CSS 改为 shadcn（Button/Input/Textarea/Badge + Tailwind），业务逻辑完全保留（QuestionPanel 的选项解析/作答/批改未动）。新增 `ui/input.tsx`、`ui/textarea.tsx`、`ui/badge.tsx`。tsc + build 通过。⚠️ CSS 死代码清理：`.tag-*`、`.q-card/.q-head/.q-body` 等已无引用可删，但 `.q-panel/.q-mini-btn/.editor-*` 被 ReviewPanel/KnowledgeEditor/PathFinder 复用须保留。剩余 8 组件（Dashboard/GraphView/ImportPanel/KnowledgeEditor/MarkdownView/PathFinder/ReviewPanel/RevisionPanel）建议按需迁移，GraphView 为 Canvas 渲染迁移价值低可跳过
- 2026-09-22：**修复向量索引两个 bug**（① `vec_map` 旧表结构 `knowledge_id` 为主键，与 chunk 级多向量设计冲突，重建报 `UNIQUE constraint failed`；② embedding 逐条串行，174 点 300s 仅完成 4 块）。修复：`SearchService.migrateMapTable()` 自动检测并迁移旧表；新增 `EmbeddingBatchFn` + `embedTexts` 批量接口；`reindexAll` 改为全量汇总 → 分批(16)embed → 事务写库。效果：**51s 完成 233 块**（原 300s 仅 4 块）。验证：语义搜索精准命中
- 2026-09-22：**写入即索引（auto-index）**——`search-service` 抽出 `collectChunks`/`embedChunks`/`writeVectors`；新增 `indexMany(ids)`（先 embed 成功再清旧行，避免 API 失败丢索引）与 `removeKnowledge(id)`；`routes.ts` 加 `autoIndex()`（best-effort fire-and-forget，失败只记 warn 不阻塞写入），挂到 create/update/delete/import/rollback/explain-save 六路径；`ImportResult` 加 `ids` 字段。验证：创建测试点 5s 后搜索以 0.923 排第一，删除后索引行归 0
- 2026-09-22：**删除子节点上提**——`knowledge-repo` 加 `reparentChildren(from, to)`；`KnowledgeService.remove()` 先查节点 → 直接子节点挂到其父 → 再软删除自身，避免孤儿节点。向量只编码 title+content（不含 parent_id），上提无需重建索引。验证：A→B→C 三级删 B，C 的 parent_id 从 B 变为 A
- 2026-09-22：**2.3 同步与互斥知识点整理**（教材 PDF 扫描版，书 99–148）——新建 14 节点（软/硬件互斥实现 7、记录型信号量、信号量三应用、苹果橘子、自旋锁、管程 4）；增量更新 5 节点（生产者-消费者补 P 顺序死锁推演、读者-写者补两套完整代码、哲学家补伪代码、互斥锁补 acquire/release、解题方法补三步法）；建 6 条 related 关系
- 2026-09-28：**R6 提交**（commit f45cca6）——题库关联表 + 题库向量索引 + 自动关联，15 文件
- 2026-09-28：**R1 缓存区完成**——draft 表（schema v6）+ DraftRepository + DraftService（复用 ImportService 拆解管线）+ HTTP /api/drafts* + MCP 8 工具（共 36）+ Web DraftPanel「缓存区」视图。test-draft 11/11、verify-r1 9/9、回归 10 套件全绿。顺带修复 `scripts/test-question-search.ts` 两处类型/语法错误（根级 `tsc -b` 恢复全绿）

## 七、工具链教训

- **Vite dev server 缓存**：改代码后页面不更新（本会话遇到 3 次：theme-toggle 按钮、复习面板、i18n）。解决：`pnpm dev --force` 重启清缓存。
- **file_edit 偶发静默失败**：StatsService 导出、路由端点、memory 更新曾静默不生效。编辑后务必验证。
- **验证写后读须串行**：并行发 DB 读取和浏览器保存会造成竞态假阴性。
- **导入含大量 $ / \ 的内容**：走脚本直调 API，避开 shell 转义。
- **git 提交信息含路径**：用 `git commit -F <file>`，避开 MSYS 路径转换。
- **后台 job 有 5 分钟硬超时**：`execute_command` 的 async 模式 job 最多跑 300s 就被 killed（server/vite 常驻服务会被周期性杀掉，表现为"fail to fetch"/HTTP 500）。长期服务须用 `Start-Process cmd.exe -ArgumentList '/c','<cmd> > log.txt 2>&1' -WorkingDirectory <dir> -WindowStyle Hidden` 脱离启动，日志重定向到文件。
- **Vite dev 只监听 IPv6**：默认 `[::1]:5173`，用 `127.0.0.1` 会 ERR_CONNECTION_REFUSED，浏览器用 `localhost` 访问。
- **tsx watch 可能卡住**：`pnpm --filter @atomkgraph/server dev` 的 tsx watch 偶发不监听，改用 `npx tsx <绝对路径>/src/index.ts` 异步启动更稳。
- **两个数据库文件隐患**：项目根曾有误生成的空 `data/atomkgraph.db`；已修复 DB 路径为基于文件位置，并删除根目录空库。
- **embedding 模型需看输入类型约定**：NVIDIA/E5/BGE 等常需 `query:`/`passage:` 前缀或 `input_type` 参数，否则检索区分度极低。

## 三.8、R1 缓存区（草稿区）（2026-09-28）

> 需求见 `docs/13-功能需求.md` R1 节；R6 提交 `f45cca6` 之后开始。

**数据层**：`schema.ts` 新增 `draft` 表（**schema v5→v6**：draft_id/title/content/status(active|archived)/processed_at/result_json/note）；`repositories/draft-repo.ts`（create/findById/findAll(status)/countActive/update/markProcessed/setStatus/delete；`result_json` 脏数据容错返回 null）

**服务层** `services/draft-service.ts`：
- CRUD + `archive`/`unarchive` + `deriveDraftLabel`（无 title 时取内容首行去 `#`，截 40 字）
- **`process(id, {parentId, tagIds})`**：复用 `ImportService`（SplitFn 依赖注入，默认 LLM 拆解管线），固定 prompt 无需调用方重述；处理**不消耗**草稿（content 保留、status 不变，仅记 `processed_at`+`result_json`）→ 可重复处理/追溯

**HTTP**：`POST/GET /api/drafts`、`GET /api/drafts/count`、`GET/PATCH/DELETE /api/drafts/:id`、`POST /api/drafts/:id/{archive,unarchive,process}`。process 路径挂 `autoIndex`（向量索引）+ `autoLink`（题库自动关联），>200 点返回 413

**MCP**：`akg_draft_create/list/get/update/process/archive/unarchive/delete`（8 个，**共 36 工具**）

**Web**：`components/DraftPanel.tsx`（活动区/归档区 Tab + 列表 + 编辑 textarea + 处理入库 + 归档/删除）；`Sidebar` 新增 `drafts` 视图（StickyNote 图标）；i18n 加 `view.drafts`

**测试**：`scripts/test-draft.ts` **11/11**；`apps/mcp/verify-r1.mjs` **9/9**（真实 HTTP + InMemory MCP 端到端，含处理入库/重复处理/归档流转/404）；回归 `scripts/run-r6-regression.mjs` 加入 test-draft 后 **10 套件全绿**

**关键约定**：
- 草稿处理与归档是**两个独立动作**：处理不自动归档，由用户手动归档（可再转回）
- 待定细节已解决：拆解错误 → 走「入库后手动删 + `result_json` 追溯」（知识库已有历史版本机制）；「作为补充挂到已有知识点」→ 传 `parent_id` 即可
- **verify 脚本放 `apps/mcp/`**：`@modelcontextprotocol/sdk` 只在 apps/mcp 的 node_modules 可解析，放根 `scripts/` 会 ERR_MODULE_NOT_FOUND（与 test-mcp.ts 同因）

---

## 三.7、R6 题库关联表 + 向量索引（2026-09-28）

R6 分两子任务完成：

**R6a 关联表**（`question_knowledge` 多对多，替代 JSON + LIKE）：
- `schema.ts`：新增 `question_knowledge(question_id, knowledge_id, source, create_time)` + 双向索引；`SCHEMA_VERSION` 4→5
- `connection.ts`：`migrateQuestionKnowledge()` 幂等回填（仅当关联表为空时从旧 `relate_knowledge_ids` JSON 一次性迁移；只回填仍存在知识点，避免悬空外键）
- `question-repo.ts`：create/update 同步写关联表（整体替换）；新增 `addKnowledgeLink`（追加，向量关联用）、`findKnowledgeIds`、私有 `hydrate`（读取时从关联表填充 `relate_knowledge_ids`，关联表为事实源）；`findByKnowledge` 从 LIKE 全表扫改为 JOIN 索引。旧 JSON 字段保留兜底但不再读

**R6b 题库向量索引 + 自动关联**：
- 新建 `services/question-search-service.ts`：整题 embed（题干+选项），独立 `question_vec` / `question_vec_map` 表（不共用知识点 vec_map）；`indexMany`/`reindexAll`/`search`/`removeQuestion`/`autoLinkKnowledge`。阈值 `DEFAULT_LINK_THRESHOLD=0.6`（按真实 embedding 调参）
- `autoLinkKnowledge`：新知识点入库时用向量匹配已有题目，经 `addKnowledgeLink(source='vector')` 建关联；幂等（INSERT OR IGNORE 不覆盖 manual）
- HTTP：`GET /api/question-search`、`POST /api/question-search/reindex`、`POST /api/knowledge/:id/auto-link`；知识点 create 后自动 `autoLink`，题目 create/patch/delete 后自动 `qAutoIndex`
- MCP：`akg_question_search`、`akg_reindex_questions`、`akg_auto_link`（共 28 工具）
- 测试：`test-question-link.ts` 7/7、`test-question-search.ts` 6/6（mock embedding）；`scripts/run-r6-regression.mjs` 9 套件全绿
- **真实库验证**：schema v5，33 题回填 34 关联；真实 embedding 重建 33 题索引成功，语义搜题精准命中信号题（distance 1.11）

**注意**：mock embedding 的 L2 距离尺度（最大 √2≈1.414）与真实模型不同，测试需传宽松阈值（1.5）验证关联逻辑；生产默认 0.6 需按真实 embedding 调参。

---

## 三.8、R2/R3/R4/R5 四线并行（2026-09-29）

本轮按用户指定顺序：**先 R5 + R4（小、独立、不碰布局）→ 再 R2 剩余组件 → 最后 R3 分区层（打地基、视觉零变化）**。schema v6 → **v8**（R5 与 R4 一次迁移完成，避免两次 bump）。

### R5 阅读计数

- **schema v7**：`knowledge` 表加 `read_count INTEGER NOT NULL DEFAULT 0`、`last_read_at TEXT`、`read_duration_sec INTEGER NOT NULL DEFAULT 0`；`connection.ts` 用 `addColumn` 幂等迁移
- **repo**：`KnowledgeRepository.markRead(id, at, durationSec)`（无条件 +1、刷新时间、累加时长）、`addReadDuration(id, durationSec)`（只累加）
- **service**：`KnowledgeService.recordRead(id, {durationSec, now})` 做**冷却判断**（`READ_COOLDOWN_MS = 3600_000`）—— 冷却内走 `addReadDuration` 且 `counted: false`，冷却外走 `markRead`。**策略在 service、持久化在 repo** 的分层刻意保留
- **掌握度**：`MasteryWeights` 加 `reading`；默认权重 **50/30/20 → 45/25/18/12**（正确率/SM-2/投入/阅读）；新增 `readingFactor(readCount, readDurationSec)` = `0.5×min(count,5)/5 + 0.5×min(sec,1800)/1800`，`count ≤ 0` 返回 0；**退化分支（无作答记录）保持纯 SM-2，不引入阅读维度**（不改变旧节点行为）
- **HTTP/MCP**：`POST /api/knowledge/:id/read`、`akg_record_read`
- **Web**：`App.tsx` 按 `selected.knowledge_id` 起 1s 计时器（进入即乐观 +1 并 `recordRead`，离开 cleanup 上报秒数）；meta 行加「阅读：N 次」（tooltip 显示 last_read_at）与「编辑时间：fmtTime(update_time)」
- **测试**：`scripts/test-read.ts` **27/27**

### R4 AI 学生评论

- **schema v8**：`comment` 表（comment_id / target_type / target_id / role / persona / content / suggestion / status / source / model / create_time）+ 2 索引
- **提示词**：`llm/comment-prompt.ts` —— `STUDENT_PERSONAS` **预设固定 5 角色**（基础薄弱的小白 / 爱钻牛角尖的同学 / 跳步质疑者 / 爱类比的同学 / 应试型学生）、`COMMENT_SYSTEM_PROMPT`、`buildCommentUserPrompt`、`parseCommentResponse`（剥 ``` 围栏 → JSON.parse → **失败兜底为纯文本**，不丢内容）
- **service**：`CommentService` 注入 `CriticFn`（与 SplitFn/ExplainFn/EmbeddingFn 同一套可测试思路）。六个关键决策：**预设角色**、**手动触发**、**只给建议不改 content**、**知识点+题目都要**、**每角色一次独立 LLM 调用（不共享上下文，避免污染）**
- **HTTP/MCP**：6 端点 + 5 工具；knowledge/question 的 DELETE 都挂了 `comments.removeByTarget` 级联清理
- **Web**：`CommentPanel.tsx`（待处理/全部 Tab、让 AI 挑刺、采纳/忽略/重开/复制建议/删除），props `{targetType, targetId, onAdopt}`；`QuestionPanel` 卡片头加「学生提问」开关 + 角标（`api.commentCount`）
- **测试**：`scripts/test-comment.ts` **37/37**（mock CriticFn）

### R2 剩余 8 组件迁移 + 死 CSS 清理

- 迁移：Dashboard / ImportPanel / KnowledgeEditor / MarkdownView / PathFinder / ReviewPanel / RevisionPanel（+ 本轮连带确认 CommentPanel/QuestionPanel/DraftPanel/TagPanel/Sidebar 均已迁完）= **13 个业务组件全量迁移**；**GraphView 有意跳过**（Canvas 2D 手绘，迁移无收益）
- `MarkdownView`：只迁工具栏按钮（`cloze-toolbar` → `Button variant="outline"`），**`.markdown/.cloze/.flip-*` 通通保留**——它们渲染的是 Markdown **输出内容**，不是 UI 外壳
- **死 CSS 清理**：`styles.css` 删 ~330 行（`.import-*`、`.q-card/.q-head/.q-body/.q-option*`、`.editor*`、`.dashboard/.stat-*/.hist*/.chapter-*/.progress-*`、`.review-*`、`.revision-*`、`.path-*`、`.tag-picker`、`.cloze-toolbar` 等）；**产物 63.00 kB → 57.51 kB（-5.49 kB）**
- 注意：需求文档里「`.q-panel/.q-mini-btn/.editor-*` 被复用须保留」是**迁移前**的旧结论；迁移后 grep 证实全部零引用，已一并删除
- 保留项（有意）：`.markdown*` 全族、`.tree/.node-row/.caret/.title/.badge`、`.detail/.meta/.content/.error`、`.graph-*` 布局类、`.tag-tree/.tag-row/.tag-chip/.detail-tags`

### R3 分区层（地基层，视觉零变化）

- **新增 `packages/graph-engine/src/partition.ts`**：`buildParentMap` / `highestAncestor`（沿 parent 链回溯 + 访问集环检测）/ `assignPartitions`（返回 `{partitions, of}`，按成员数降序 + 算质心）/ `partitionOf` / `subgroupByParent`
- **改造 `lod.ts`**：`clusterNodes(nodes, zoom, arg: number | ClusterOptions)` —— 第 3 参**双形态**保证向后兼容；带分区时网格 key 从 `gx,gy` 变为 `gx,gy@分区id`，簇标签变 `数学 · 12 项`。另加便捷入口 `clusterNodesByPartition` / `partitionMap`
- **`GraphView.tsx`**：`assignPartitions(visible)` → `clusterNodes(visible, zoom, {partitionOf, partitions})`；不传分区时行为与旧版**逐字节一致**
- **对抗性测试证明边界**：两个学科的 6 个节点塞进**同一网格** → 旧版聚成 1 个混合簇、新版分裂 2 个纯分区簇，并有专门断言「无任何簇跨分区」
- **测试**：`scripts/test-partition.ts` **31/31**

### 回归与文档

- `scripts/run-r6-regression.mjs` 从 10 套件扩到 **17 套件**（补 test-mastery / test-db / test-graph-engine / test-tag-vnodes / test-read / test-comment / test-partition）→ **全绿**
- 顺带修的旧断言：`test-mastery.ts` 综合期望 68 → **60**（权重变了）；`test-db.ts` 硬编码 `schema_version === '1'` → 改为断言 `SCHEMA_VERSION`（这条 TODO 在文档里挂很久了，终于清掉）；4 个 `Knowledge` 字面量补 `read_count/last_read_at/read_duration_sec`
- 文档：`docs/13-功能需求.md`（R2/R4/R5 → ✅、R3 → 地基层完成 + 待续清单）、`docs/08-实现现状.md`（schema v8 / MCP 42 工具 / HTTP 60 端点 / 13 组件 / 26 测试脚本）、`apps/mcp/SKILL.md`（工具数 36 → **42**，补 R4/R5 工具表）

### 规模指标（更新后）

| 指标 | 数值 |
|---|---|
| Schema 版本 | v8 |
| MCP 工具 | 42 |
| HTTP 端点 | 60 |
| Web 组件 | 13（全部 shadcn/Tailwind）|
| CSS 产物 | 57.51 kB（清理前 63.00 kB）|
| 回归套件 | 17（全绿）|

### R3 待续（视觉增强层，本轮**刻意未做**）

分区外框/底色、缩放聚合动画、块级重排（「拆迁」触发）、「撑开」兜底、节点尺寸随缩放连续插值。

**踩坑记录**：
- 一次 `Edit` 误把 `routes.ts` 的 `POST /api/relations` 整个 handler 连带替换掉（我的 old_string 恰好跨过了它），及时发现并在同一次编辑里补回。**教训：改 `routes.ts` 这种长文件时，old_string 只取目标块，不要把相邻路由当上下文一起圈进去**
- `test-partition.ts` 里 `N(id, parentId, x, y, title?)` 是 5 参签名，环状 fixture 写成了 2 参 → TS2554

---

## 三.9、R59 侧边对话工具面对齐 MCP（2026-11-03）

> 需求见 `docs/13-功能需求.md` R59 节。

**根因**：R50 把 MCP 的 63 个「一动作一工具」合并成 12 个 action 派发工具后**只有 MCP 拿到了合并结果**；`packages/core/src/services/chat-service.ts` 里仍写着自造 8 个扁平工具（`knowledge_tree` / `knowledge_detail` / `knowledge_neighborhood` / `search_knowledge` / `create_knowledge` / `update_knowledge` / `create_question` / `create_relation`）——名字对不上还算轻的，**参数悄悄缺失**才是要害：R25/R26/R29/R53 陆续加的 `references` / `content_file` / `sub_questions` / `visualizations` / `visualization_file`，chat 侧那份定义里一个都没有，模型想传也无从传起，且**没有任何机制会报错**。

**做法：单一工具目录 + 注入传输层**

- **新增 `packages/shared/src/agent/`**（`types.ts` 契约 + `api.ts` HTTP 方法清单 + `catalog.ts` 目录 + `index.ts`）：`createToolCatalog(api)` 装配 12 个对外工具；`createApi(transport)` 的传输层由调用方注入（`ApiTransport = (method, path, body?) => Promise<{status, body}>`）。`ToolDef = { name, description, inputSchema, write?, handler }`。
- **`packages/shared/package.json`** 加子路径导出 `./agent` → `./src/agent/index.ts`（**Node-only**：根 `src/index.ts` 必须保持浏览器安全，所以不做进根导出）。
- **MCP 侧**注入 `fetch` 传输（`apps/mcp/src/client.ts`，连 `127.0.0.1:3939`）；`apps/mcp/src/server.ts` 从 **2265 行缩到 68 行**，只留 MCP 协议注册；`LEGACY_TOOLS` / `TOOLS` 仍导出供既有 `verify-*.mjs` 用。
- **侧边对话侧**注入 Fastify `app.inject` 传输（`apps/server/src/routes.ts`）——**直接打本进程同一套路由**，免去自连端口（端口被占 / 反代 / HTTPS 都能踩坑），且校验 / 历史版本 / `md_check` / 向量索引与手工录入走同一条路径。响应体自己 `JSON.parse`（inject 返回裸字符串，非 JSON 包成 `{error}` 交给 `ApiError`）。
- **`chat-service.ts`**：删掉 `AGENT_TOOLS` 与 8 个扁平工具及其 helpers；工具来自 `createToolCatalog(deps.api).tools`，`listTools()` 返回 `ToolDef[]`，`execTool()` 按名查目录；`AGENT_SYSTEM_PROMPT` 改写为按 action 说明（读结构 `akg_knowledge_query` 的 tree/detail、写 `akg_knowledge` 的 create/update）。
- **`ToolDef.write?: boolean`** + 11 个合并工具标 `write: true`；`/api/chat/tools` 直出 `name/description/write`；`ChatPanel` 的工具卡据此渲染「写操作」琥珀色角标。

**新增验证 `apps/mcp/verify-agent-parity.mjs`（26/26）**：三方（HTTP `/api/chat/tools` / `ChatService.listTools()` / MCP `TOOLS`）名称+顺序、`description` 逐字、`inputSchema` 深比较、`write` 标记、action enum 与未知 action 报错、静态检查（chat-service 无第二份工具定义 / 经 `createToolCatalog` / 从 `@atomkgraph/shared/agent` 导入）、`api.ts` 71 个调用点对 `routes.ts` 106 条路由的路径 parity，以及 `[8]` 段**执行链路**——把 `app.inject` 传输接到同一份目录上真跑建点 / 读树 / detail 回全文 + `md_check` / 建题 / 建关系 / 404 透传 `ApiError(404)` / 未知 action 报错。

**踩坑**：

- 生成器切 `api.ts` 时把老的 BASE-based `request()` 也带上，文件里同时存在两套请求实现 → 在 `typeDecls` 里剥掉并加自检断言。
- `createApi` 标 `: Api` 返回类型而 `Api = ReturnType<typeof createApi>` → `TS2577` / `TS2456` 循环引用，**去掉返回类型注解**即可。
- parity 路径检查器的假阴性：`api.ts` 路径里有 `` `/api/questions${qs.length ? `?a=${x}` : ''}` `` 这种**嵌套模板串**，正则啃不动 → 手写花括号配平扫描器（跳过字符串与嵌套模板，整体换占位符）。
- `[5c]` 断言口径写错：62 个 action **去重后动作名只有 41 个**（`create` 同时用于知识 / 标签 / 题 / 关系 / 草稿），断言应是「动作总数 62」。
- `[8e]` 起初写 `detail.content`——实际返回结构是 `detail.knowledge.content`（路由层层包了一层）；`[8h]` 起初断言错误消息含 `404`，实际 `ApiError` 的 message 只带后端原文，**status 在 `err.status`**，断言改为 `err instanceof ApiError && err.status === 404`。

**验证**：`verify-agent-parity.mjs` **26/26**、`verify-protocol.mjs` **16/16**、`test-mcp.ts` 全通过、`verify-r1/r26/r27/r28/r29/question/references/field-ops/move-batch/neighborhood` 全绿、`tsc -p apps/{web,server,mcp,cli}/tsconfig.json --noEmit` 四包全 0。

> 已知噪音：`verify-feed-api.mjs` 断言全绿（6/6）但退出码 `-1073740791`——Node 24 在 Windows 上 libuv 关闭句柄的既有崩溃，与 R59 无关。
> 根级 `npx tsc -b` 仅剩一条**既有**失败：`scripts/test-filter.ts(1,45) TS2307`（引用了不存在的 `../src/mcp/lib/storage`，未跟踪的遗留脚本）。

## 三.10、R60 可视化判定流水线（2026-11-04）

> 需求见 `docs/13-功能需求.md` R60 节；实现细节见 `docs/15-内容录入流水线.md` 第三十二章。

**要治的病是「静默多产」**（前三十一章的病基本是静默丢失，这一章反过来）：把「给知识点做可视化」交给模型，它几乎必然退化成「每个都做」，产出「把正文分段塞进 `<p>`/`<li>`」的**假可视化**——语法合法、语义沾边，在详情页里和正文没有任何区别。它比「没有可视化」更糟：占了位置、拉长了页面、让人以为「这里有个能交互的东西」。

**核心不是「怎么生成 HTML」，是「怎么在生成之前拦下来」。**

**两次独立调用，判定在前**：
- 判定只输出 `{worth, kind, reason, plan}` 的 JSON，**输出契约里没有 HTML 的位置**。实测合成一次（「判断并生成」）时 8 个节点产出 8 份、其中 5 份假可视化——成本沉没：模型写 HTML 的过程中已经投入预算，它会倾向「既然都写了就算值得」。
- 生成只在 `worth=true` 时被调用，输出**裸 HTML + 注释头**（`<!--TITLE:…-->` / `<!--DESC:…-->` / `<!--HEIGHT: n-->`）而**不是 JSON**：5~40KB 的 HTML 塞进 JSON 要多转义一层，转义错误率随体积线性上升（`json-repair.ts` 那堆补丁全是为这个坑写的）。`parseVizArtifact()` 只做「剥围栏 → 读注释头 → 从第一个 `<!DOCTYPE`/`<html`/`<svg`/`<canvas` 截到最后一个 `</html>`」。

**硬审核是唯一闸门**（模型说「我做了交互演示」是最不可信的自述）。`auditHtml()` 顺序：空 → 无交互（`VIZ_NO_INTERACTION`）→ 外链（`VIZ_EXTERNAL_REF`）→ 超 256KB（`VIZ_TOO_LARGE`）。
- **「无交互」必须排在「外链」之前**：假可视化通常也没有外链，先判外链会把它放过去。
- 超 256KB 不能省：写入层 `normalizeVisualizations()` 对超限项是**静默丢弃**的，不先拦就变成「日志说生成成功、库里什么都没有」。
- 外链唯一豁免：内联 SVG 的 `xmlns="http://www.w3.org/2000/svg"`（少了它部分浏览器不渲染 SVG，而它长得完全像外链）。
- **截断（`finish_reason=length`）要单独拦**：半份 HTML 里 `<script>` 与 `</html>` 往往都已出现，审核两条判据都满足 → 落库后表现为「某个按钮点了没反应」，而「本来没这个按钮」和「按钮坏了」长得一模一样。

**提示词被实测打脸两次**：第一版开头写「你的任务**不是**尽可能多做，而是筛掉不该做的——绝大多数知识点都不需要交互 HTML」。8 个体系结构节点只留 1 个：「存储器分Bank设计」（正文给了 4 个可调量 + 1330 bank 算式，典型 `parameter`）被判「纯数值计算」，「两级存储层次性能参数」（AMAT 公式）被判「纯代数推导」。这不是筛得准，是把**「有参数可调」和「有一堆数字」混为一谈**；开头那句倾向把模型推向「能不做就不做」，然后它给所有东西找借口。**判据写得越像口号，模型越会拿它当免责声明。**
改法：① 开头改「按判据**如实**判断。能就判 true」+「不要为了省事一律判 false」；② 每条「不该做」标**反例边界**（「纯符号推导」后紧跟「只把公式排版出来确实不值得，但公式里『某量变→结果变』是可交互的」）；③ 加**五步判断顺序**（量变 → 过程 → 结构 → 可对比 → 都不是才 false），把判 true 变成走完清单的结果。校准后同批 **3 值得 / 5 跳过**，5 条 reason 都准确指名类别。

**「判不出来」必须当「不值得」**：`parseVizVerdict()` 宽容 `worth` 写法（`true`/`"true"`/`1`/`"是"`）与围栏夹带，但**缺省一律 `false`**。「判不出来就做」会让整条流水线退化成「全都做」；宁可漏掉一个还能手工补（R58），也不要在库里堆假可视化。

**模型配置必须单独一套 `LLM_VIZ_*`**（`loadVisualizeConfig()`，不回退 CHAT，默认 `nvidia/nemotron-3.5-bolt-e4b`）：
- 最初复用 CHAT（`minimax-m3.1-flash`）。**11-03 深夜还是好的，11-04 凌晨已退化到「1 token 请求挂 1696 秒才报错」**——8 节点批量跑全军覆没在 `请求超过 180000ms 没有响应` 上。
- 换 `nemotron-3.5-bolt-e4b`：判定 8 节点 **22 秒**，生成 5~9KB 交互 HTML **约 1 分钟**，`reasoning=0`。
- **生成必须用非推理模型**（同一坑的第三次复发，前两次在 R30 拆解阶段）：推理模型把正文写进 `reasoning_content`、`message.content` 交**空串**，而 `finish_reason` 仍是 `stop`（不是 `length`）——**任何按截断判断的逻辑都看不见**。表现为整批随机掉一个节点、报「判定返回的不是合法 JSON：(空)」，单跑同一个节点又是好的。兜底：判定正文为空时**加大预算重试一次**（1024 → 4096），多花的是思维链的钱。
- 生成超时必须显式给（`GEN_TIMEOUT_MS = 600_000`）：默认 180s 是给「抽题/挂知识点」这类短输出定的，写 40KB HTML 必然被掐断，而掐断后重试仍是 180s → 这个功能在默认配置下压根跑不起来。

**落库**：`visualization_upsert` 单条追加，**不用 `visualizations` 整组替换**（会抹平别人/上一轮做的）。已断言：已有且无 `--force` → `existing` 不覆盖不追加；`--force` 是**追加**（库里 2 条、id `viz-1,viz-2`）；落库**不动正文 `content_hash`**。

**实测落库**（真实库）：寄存器换名消除WAR/WAW **9.4KB**(algorithm)、存储器分Bank设计 **5.8KB**(parameter，滑块默认值就取正文的 32 处理器 / 4 load + 2 store / 2.167ns，实时算出 1330)、乱序执行与流水线改造 **7.2KB**(structure)。
**已知误判**：「两级存储层次性能参数」仍归到「纯符号推导」。修它要**加具体反例，不能放宽判据**——放宽会让整条流水线退回「全都做」。

**工具与验证**：
- `npx tsx scripts/viz-ingest.ts --filter <标题> --judge-only`（先只判，几十秒）/ 默认 dry-run / `--apply` / `--force` / `--retries` / `--out`。
- `scripts/test-visualize.ts` **53/53**（离线单测，模型替身）：判定解析 11 / 硬审核 16 / 编排落库 26。
- `scripts/verify-viz-pipeline.mjs` **53/53**（在线端到端，真打模型真写库；`--skip-generate` 只验判定约 30s）。两者分工刻意：前者验逻辑分支可进 CI，后者验「配置和模型现在还活着」——模型可用性是动态的。
- 关键断言（一旦退化成全都做必须红）：`[C2]` 判定 false 时**生成调用次数为 0**、`[E4]` 被拒产物**一字节不落库**、`[E12]/[E13]` 截断产物被拒、`[A5]` 缺 `worth` → 不值得、`[D7]/[D8]` 已有则跳过（dry-run 也不越过）。
- `tsc -p apps/{web,server,mcp,cli}/tsconfig.json --noEmit` 四包全 0。
