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

**测试**：`scripts/test-draft.ts` **11/11**；`apps/mcp/verify-r1.mjs` **9/9**（真实 HTTP + InMemory MCP 端到端，含处理入库/重复处理/归档流转/404）；回归 `scripts/verify/run-r6-regression.mjs` 加入 test-draft 后 **10 套件全绿**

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
- 测试：`test-question-link.ts` 7/7、`test-question-search.ts` 6/6（mock embedding）；`scripts/verify/run-r6-regression.mjs` 9 套件全绿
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

- `scripts/verify/run-r6-regression.mjs` 从 10 套件扩到 **17 套件**（补 test-mastery / test-db / test-graph-engine / test-tag-vnodes / test-read / test-comment / test-partition）→ **全绿**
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

## 三.11、侧边对话日志分析与工具面修复（2026-11-04）

> 分析全文见 `docs/19-侧边对话日志分析.md`；验证脚本 `scripts/test-chat-tools.ts`（33/33）。

**数据**：`chat_session` + `chat_message` 两表，18 会话 / 374 消息 / 150 次工具调用（11-02 ~ 11-04）。
导出与分析脚本在 `.cache/chat-{export,analyze,args,errors,tokens,ids,probe}.{ts,mjs}`。

**总量画像**：工具报错 8 次（5.3%）；累计 prompt token **2,370,125**；单会话峰值 61,076（仅 5 轮）。

**根因（一次说清所有参数类报错）**：`buildMergedTool`（`catalog.ts`）把 12 个资源域的多个旧工具平铺进一个 schema，
`required` 只能是 `['action']` —— **每个 action 自己的必填参数在 schema 里完全不可见**，
只在运行时由 handler 抛错。于是模型只能靠试错：`akg_question` 有 39 个平铺属性，
模型看到 `query`（属于 `search`）就拿去调 `similar`，被拒后再猜一次。8 次报错里 5 次是这么来的。

**修的五处（原则：让模型看得见，而不是让它更努力）**：

1. **逐动作必填写进 `action.description`**（`similar→content；detail→question_id；…`）。
   不用 `if/then/allOf` 条件 schema —— OpenAI 兼容层支持不稳，而 description 所有端点都保证喂给模型。
2. **`similar` 接受 `query` 别名**：handler 里兜底（`content` 显式给出时不覆盖）。
3. **`root_id` 落空不再误报「知识图谱为空」**：拆成「root_id X 不存在（库里有 N 个节点，不是空的）」
   + **回给可用根节点列表（含 id）**。原文案把模型带沟里了 —— 库里有 994 个节点，
   模型编了 `root_id="__math__"` 拿到「为空」后以为图谱是空的，停止下钻。root_id 有效时不多打接口。
4. **`knowledge_type` 报错带替代建议**：`suggestKnowledgeType()` 映射（`method→skill`、`concept/theorem→fact`…），
   报错变「允许值：…；你要的是不是 "skill"？」。**只建议、不静默改写** —— 把「方法」自动压成「技能」
   会污染分类且不可逆。判据没放宽（仍是 5 个值）：库中留存的 `concept`(13)/`method`(9)/`theorem`(3)
   说明这曾是合法口径、模型记住的是旧版本，该补的是报错指引。
5. **锚点 id 必须注入上下文**：`buildPrompt` 原先只注入 `nb.path`（标题链「数学 / 微积分 / 泰勒展开」），
   **锚点自己的 id 从没进过上下文** → 模型编了个 uuid（`7c0c5bd0-…`）去调 neighborhood。
   现在注入「锚点自身 id」+「子节点(标题(id))」+「id 只能来自这里或工具返回值，不要自己造」，
   系统提示词同步加规则。选「显式注入」而非「工具默认取锚点」：显式优于隐式，模型知道自己操作的是什么。
6. 附带：`update` 描述与 `EMPTY_UPDATE` 报错都点明「**不接受 parent_id，换父节点用 move/reparent**」
   （日志里模型用 update 传 parent_id → 空 patch 报错，白跑一轮）。

**未做（收益大但要动 schema / 有风险）**：
- **历史全量装入**：`buildPrompt` 注释明说「不做窗口截断」，每轮把全部历史（含工具调用与结果纯文本）重装。
  实测 chat_bd95f24636a041c1 13 轮从 11924 涨到 36836；chat_7179aad090a8493d 首轮就 56,955。
  累计 237 万 prompt token 绝大部分是重复装入的历史。
- **schema 瘦身**：12 个工具 schema 合计 26,751 字符（每次调用固定付）。首轮 prompt 1,304 token 几乎全是它。
- **日志缺口**：`tool` 消息的 meta 只有 `full`，**没有 args** —— 分析时必须去前一条 assistant 的
  `tool_calls` 里按 `tool_call_id` 配对；按「同会话同工具名」猜会得出一堆**假的重复调用**（我第一版就踩了）。
  另外没有耗时、没有 `ok` 布尔标记，都要靠正则猜。

**验证**：`scripts/test-chat-tools.ts` **33/33**、`apps/mcp/verify-agent-parity.mjs` **26/26**
（工具面仍与 MCP 逐字一致）、`verify-protocol.mjs` **16/16**、`tsc -p apps/{web,server,mcp,cli}` 四包全 0、
`test-{services,outline,neighborhood,revision,visualizations,visualize,references,question-ops}` 全绿。

> 修复效果**未做线上验证**：改的是「模型看得到什么」，只能在真实新对话里体现。
> 下次用侧边对话实际录一道题，看是否还出现参数猜测与编造 id。

---

## 三.9、R61 题库视图（P0 地基 + P1 查询层，2026-11-05）

> 需求：知识点处只展示部分题目，完整题目给独立视图；要能按「数学/计算机」这类范围筛；
> 范围确定后能在「按卷」与「按知识点」两个视角间切换；综合题排在基础题之后并按关联知识点数排序。
> 三条用户决定：**卷不设门槛**（1 题也是卷）、**卷只在录入时设置**（不从 source_detail 反解）、
> **18 道未关联题要重新关联**；掌握度仍在调研，全案**零掌握度依赖**。

### 实测基线（真库 291 活题 / 994 活知识点）

| 指标 | 值 |
|---|---|
| 关联数分布 | 0→18 / 1→**154** / 2→79 / 3→34 / 4→5 / 5→1 |
| 层级 | 基础 154 / 综合 119 / 未关联 18 |
| 数学子树 | 68 题 |
| 计算机子树 | 205 题 |
| 两子树重叠 | **0**（设计上不假设永远如此） |
| 微积分子树 | 67 题（**直接挂 0**，全在子节） |
| `source='exam'` | 24 题（旧实现筛不到） |
| 有失效关联的活题 | **6**（12 零关联 + 6 失效 = 18） |

**「未关联 18」的构成是本轮的关键发现**：旧口径只看得见「零关联」的 12 道，
另外 6 道因「关联指向已软删知识点」而隐形。

### P0 三处修复（都有真 bug，不是新功能）

1. **`source` 筛选静默丢弃**。库里有 24 道 `source='exam'`，但 `Question.source` 声明为
   `'ai' | 'manual'`，且 repo/路由/MCP 三处都按白名单过滤 →
   `?source=exam` 的条件被丢掉、**返回全库 291 道**。修法：类型放宽为 `QuestionSource = string`；
   repo 只如实过滤；路由用 `distinctSources()`（库里实际值）校验，未知值 **400 并列出可选值**
   （既不限制新来源，也不静默回落）。

2. **失效关联导致「永久跳过重挂」**。`linkQuestions` 用 `findKnowledgeIds`（**不过滤软删**）
   判「已有挂载」，于是关联指向已删节点的题被永久跳过。新增 `liveKnowledgeIds()` /
   `staleLinkCount()`；`hydrate` / `linkQuestions` / `unified.linkIngestedQuestions` 三处改用它；
   `deepestKnowledgeId` 补 `JOIN knowledge deleted_at IS NULL`（否则答题 `recordAnswer`
   可能写进已删节点、**掌握度静默不动**）。
   **失效边刻意保留不删**（软删可恢复，恢复即复活），只在读路径过滤。

3. **排序无真相源**。新增 `packages/shared/question-order.ts`：
   `questionTier` / `compareQuestions` / `questionOrderKeys` / `questionOrderSql` /
   `questionCursorPredicate`。**SQL ORDER BY、keyset 游标、JS 比较器三者同源**，
   由 `test-question-order.ts` 的 500 条随机数据逐位锁定。
   两个踩坑：① `paper_no` 必须用**裸字符串比较**（SQLite 默认 BINARY，`'10' < '2'`），
   用 `localeCompare({numeric:true})` 会在第 1 位就与 SQL 分叉；
   ② `questionOrderSql` 一度接受 `coverageExpr` 参数——那是陷阱（传错别名只在运行时
   `no such column`）。改成**别名由模块规定**（调用方必须用 `QUESTION_LIVE_CTE_SQL`）。

### P1 查询层

- **schema v24**：`paper` / `paper_part` 两表 + `question` 四列
  （`paper_id` / `paper_part_id` / `paper_no` / `paper_order`）。
  索引**必须**在 `migrate()` 的 `addColumn` 之后建（R31 教训）。
- **`QuestionQueryService`**：范围（`all` / `knowledge` 子树 / `unassigned` / `orphan`）、
  层级、题型、难度带、卷、完整性、关键词过滤 + Facets + keyset 游标分页。
  范围展开走**递归 CTE**，不预先查 id 列表（宽子树会撞 SQLite 999 变量上限）。
- **`total` 与 `scope.total` 是两个数**：前者「筛出来多少」（分页要用），
  后者「这个范围本来有多少」——混成一个数就无法区分「范围是空的」与「筛得太窄」。
- **Facets 在「除自己之外」的过滤条件上算**：勾了「基础题」后，「综合题」的计数
  仍是 119 而不是 0（否则用户以为综合题一道都没有）。
- **HTTP**：`GET /api/questions` 双路径。**旧路径保持裸数组**（MCP/CLI 依赖），
  只有带「视图信号」参数（`scope`/`tier`/`sort`/`cursor`/`with_facets`/…）才走视图路径。
  ⚠️ `limit` / `mode` **不算信号**（两条路径共用，MCP 常只传 limit）。
  新增 `/api/papers`（列表含散题池虚拟条目）/ `/:id` / `/:id/parts` / `/:id/attach`。
- **卷删了不删题**：题退回散题池（`paper_id=''`），与知识点软删「子节点上提」同思路。

### 契约（不可随意改）

- **卷只在录入时设置**。存量 291 题**全部是散题**，这不是缺陷是设计的必然结果——
  整卷视角的价值在「卷面顺序 + 配分」，而顺序只有录入时才知道
  （`exercise-sheet.ts` 切出来的 `groups[].questions[].no` 就是有序的）；
  事后从 `source_detail` 反解题号已被 R37 证伪（题号正则没有尽头）。
- **`paper_order` 由落库层顺序生成，不由模型/调用方给**（给了等于每次跑都换卷面顺序）。
- **`identity_key` 复用只认 `confirmed=1`**：否则一次 dry-run 就会让后续导入
  「复用」一张没确认过的空卷。
- **一切计数按「活关联」口径**。`question_knowledge` 的边在知识点软删时保留，
  读路径必须 JOIN 活知识点。⚠️ 写这类统计 SQL 时**必须带 `q.deleted_at IS NULL`**——
  漏掉会得到 265 而不是 6（那 259 道是已软删的历史测试夹具），这个错我犯过一次。

### 验证

| 脚本 | 结果 |
|---|---|
| `scripts/test-question-order.ts` | **47/47**（含 SQL≡JS 等价性、500 条随机数据） |
| `scripts/test-question-view.ts` | **102/102**（真库副本：范围/排序/分页/facets/卷/分组） |
| `scripts/test-relink.ts` | **52/52**（目标口径同源/四种结局/不硬凑/prune 干跑） |
| `scripts/test-paper-ingest.ts` | **58/58**（PaperPlanner/覆盖卷/幂等/降级散题池/`--from-plan` 字段映射） |
| `scripts/verify-r61-p0.ts` | 真库 P0 验证（source=24、未关联=18、SQL≡JS 逐位相同） |
| `scripts/verify-r61-api.mjs` | **125/125**（app.inject：双路径/参数校验/卷 CRUD/重挂/with_total/录入建卷） |
| `scripts/verify-r61-live.mjs` | **38/38**（打真实端口，证明 tsx watch 重载 + schema 迁移生效） |
| `scripts/verify-r61-ui.mjs` | **30/30**（真实 Chrome：详情页只显示 3 条 / 跳转预设范围 / 范围切换 / 两个 Tab / 排序 / 零 JS 错误） |
| `scripts/verify/run-r6-regression.mjs` | **25 套件全绿** |

### P3 录入建卷（`ingest/paper-plan.ts`）

- **`PaperPlanner.plan()`**：按 `identity_key` 建或复用卷，按传入顺序建大题
  （`ensurePart` 同名幂等——往已有卷补录不叠重复大题）。
- **`paper_order` 由落库层顺序生成**，不信调用方也不信模型。编法就是
  **全卷连续递增**（起点 = 该卷现有最大值，所以补录不撞号）。
- 三条降级都有明确归宿：
  · 无 `identity_key` / 空标题 → 不建卷（**一份没名字的材料不该冒充一张卷**）；
  · 题的 `paper_part` 匹配不上预建大题 → **仍挂进卷**，只是 `paper_part_id=''`
    （宁可「在卷里但没大题归属」，也不要因大题对不上就把它踢出卷）；
  · 卷创建失败 → 返回 null，题全进散题池（题是主产物，卷是增值信息）。
- 预检卷（`confirmed=false`）**不参与 `identity_key` 复用**，但再次 `plan` 时会被
  **提为已确认并复用**，且这件事留 warning（不能静默——否则用户不知道
  自己上次 dry-run 留下的卷被转正了）。
- 入口：`know-ingest.ts`（新增 `--no-paper`）、`POST /api/ingest/apply` 的 `paper` 字段、
  `applyUnifiedPlan({ paper })`。

### 本轮踩到的六个真 bug（都不是测试写错）

1. **分组 id 选错列**（`groupsByKnowledge`）：子查询里写
   `SELECT qk.question_id`（应为 `qk.knowledge_id`），于是每个分组标题变成
   题目 id（`q_00bf…`）、`infoOf` 查不到 → 全部显示 id。
   **隔离测试没抓到**（那里只断言分组数），是靠 `verify-r61-live.mjs`
   打印分组标题才发现的。修完立刻在 `test-question-view.ts` 补了
   「分组 id 必须 `kn_` 开头」「标题不是 id」两条断言。
2. **`with_total` 没实现**：`/api/knowledge/:id/questions?limit=3` 只回 3 条，
   前端把 `array.length`(3) 当总数 → 标题显示「配套题目（3）」、
   「查看全部」按钮因 `total > items.length` **恒假而永不出现**，
   用户根本没有入口看到剩下的 7 条。是真的**功能不可达**，不是显示问题。
3. **前端分桶口径与后端不一致**：前端用 `relate_knowledge_ids[0]`（插入顺序）
   分桶，后端按「最深」分组 → 前端分到的 id 在后端分组里不存在 →
   标题显示 `(加载中…)`。修法：查询返回值加 `owner_knowledge_id`
   （与 `deepestKnowledgeId` 同一个子查询），前端改用它。
4. **统计 SQL 漏 `q.deleted_at IS NULL`**：口径错成 265 而不是 6
   （那 259 条是已软删的历史测试夹具）。这个错我在 `verify-r61-p0.ts`、
   `pruneStaleLinks`、测试里**各犯一次**，现在三处都钉了正确值。
5. **`paper_order` 按 part 重置**（最严重，会直接毁卷面顺序）：
   `makeOrderAllocator(paperId, partId)` 按 `(卷, 大题)` 各自查最大值，
   于是「一、单项选择题」的第 1 题与「二、解答题」的第 1 题拿到**同一个**
   `paper_order = 1`（实测 `[1,1,2,2]` 而不是 `[1,2,3,4]`）。
   `paper_order` 是**全卷**排序键，必须全卷唯一递增。
   这个 bug 是 `test-paper-ingest.ts` 抓到的（断言直接比对号码序列，
   而不是只断言「有几道题归入卷」）。
6. **测试自己污染了库**：`verify-r61-api.mjs` 的 §8 造了 5 道无关联的题，
   导致后面 §7 的「未关联 = 18」变成 23，把**正确实现判成失败**。
   教训：往同一个库副本里写数据的测试必须自己收尾（§8 结尾逐题软删 + 断言恢复 18）。
7. **`--from-plan --apply` 必崩**（2026-11-05 复盘时发现，**此前从未跑过**）：
   `sourceNameOf(args, doc!)` 里的 `doc` 在 `fromPlan` 分支下恒为 `null`
   （第 179 行 `let doc = fromPlan ? null : await loadDoc(...)`），
   于是 `Cannot read properties of null (reading 'title')`。
   崩的这条路径正是脚本**自己推荐的**用法（`--save-plan` 的配套「审阅后落库」），
   而 dry-run 不经过这段（早 `return` 了），所以一直没暴露。
   修法：`sourceNameOf` 签名改收 `ParsedDocument | null`，
   `from-plan` 下依次回退 `--source` → 计划文件名 → `未命名材料`。
8. **`--from-plan` 时卷建不起来**：`sourceHash` 只从 `--token` 或文档算，
   `from-plan` 两条都没有 → `undefined` → `applyUnifiedPlan` 里
   `...(opts.sourceHash ? {identityKey} : {})` 传不下去 → `PaperPlanner.plan` 直接返回 null。
   修法：`from-plan` 补一条 `sha256(JSON.stringify(plan))`——同一份计划再导 hash 相同，
   卷复用、题被指纹查重，与直接解析文件效果一致。
9. **`paper_part_id` / `paper_no` 全落空**（最隐蔽，**不报错**）：
   `plan.questions[i].question` 是 `BuiltQuestion`，字段名是 `group` / `no`；
   而 `applyQuestions` 读的是 `ExtractedQuestion` 的 `paper_part` / `question_no`。
   **建计划那条路映射了**（`unified.ts` 原第 340/343 行），
   **落库那条路没映射**（`plan.questions.map((q) => q.question)` 直接喂）。
   结果：卷建起来了、两个大题也建好了，但**5 道题的 `paper_part_id` 全是 `''`**、
   `paper_no` 全空——也就是「题在卷里，但不属于任何大题」，卷面题号这个排版事实也丢了。
   之所以静默：`apply.ts` 的 `placeInPaper` 对匹配不上的大题是**故意降级**的
   （仍挂卷、`partId=''`），于是缺陷行为与设计行为长得一模一样。
   修法：抽 `attachPaperFields()`，**两条路径共用**（正如 `paper-plan.ts` 头注释反对的
   「两份实现迟早分叉」）。`test-paper-ingest.ts` 新增 §5 四条断言锁死，
   并把变异测试验证过：去掉映射后 `5-3`/`5-4` 立刻红（`[null,null]` / `["",""]`）。

### 工具链教训（本轮新增）

- **SQL 模板字符串里不能出现反引号**：`schema.ts` / `question-query-service.ts`
  的 SQL 都是 JS 模板字面量，注释里写 `` `qk.knowledge_id` `` 会**提前结束模板**，
  报出一堆莫名其妙的 `TS1005 ',' expected`。踩了两次。SQL 注释里的标识符用
  普通引号或直接裸写。
- **改测试的 PowerShell 管道会毁掉 UTF-8**：`(Get-Content -Raw) -replace ... |
  Set-Content -NoNewline` 把中文字符串写成乱码（`invalid UTF-8 text`）。
  要改文件用 `edit` 工具，别用 PS 做文本替换。
- **UI 测试不要用固定 `sleep`**：点击 → setState → 重算 params → fetch →
  重渲染，这条链耗时不定；固定等待会得到「一步落后」的假失败。要用
  **等值轮询**（`waitForValue(fn, expected)`）。而且判据必须是「等于期望值」
  而不是「truthy」——旧值（如 10）在点击后仍会渲染一帧，truthy 判据会立刻
  返回那个过期值，于是所有范围切换都被判成「没生效」（一次错了四行）。
- **定位题库视图的 `aside` 不能用 `h2.closest('main')`**：结构是
  `<main class="questions-main"><aside/><main/></main>`，含 h2 的 `<main>`
  与 `<aside>` 是**兄弟**。用「含『未关联』按钮的 aside」定位才稳。
- **Vite dev 只监听 IPv6**：UI 测试要用 `http://localhost:5173/`，
  写 `127.0.0.1` 会 ERR_CONNECTION_REFUSED（memory.md 早有记录，又踩一次）。
- **`source` 用宽松 string**：收窄成联合类型会让读路径白名单过滤，
  未知取值被静默丢弃 → 筛选失效。校验放在**路由层**（按库里实际值，未知 400），
  类型本身保持开放。

### P5 变式题族（`services/variant-service.ts`）

用户原始需求里的一条：「有些题目还有变式题，应当被整合在一起」。

**起点数据**：`variant_of` 字段 v19（R39）就建好了，但实测**全库 0 条**——
它只在导入时 `dedupe.ts` 判定为 `variant` 才写，而历史数据都是手工/脚本录入的，
从没走过那条路。同时扫 219 条 `source_detail` 发现 **6 道**明确标了派生关系
（`自编变式·…` ×5、`经典积分不等式变体` ×1）——人脑里早有变式概念，只是库不知道。

**三段式**（成本递增，可分别执行）：

| 段 | 做法 | 成本 | 实测覆盖 |
|---|---|---|---|
| ① 源文本反填 | 从 `source_detail` 抽派生标记 + **骨架前缀必须相同** | 零 | **6 道全部** |
| ② 骨架召回 | 前缀相同 → 候选（不判定） | 零 | — |
| ③ 模型判定 | 复用 `dedupe.ts` 四态 | 每题 1 次调用 | 未做 |

**标记词分两级**（误判风险不同）：

| 级别 | 词 | 条件 |
|---|---|---|
| 强 | 变式 / 变体 / 改编 / 仿照 / 仿题 | 出现即可 |
| 弱 | 推广 | 必须另有强词或《书名号》引用 |

「推广」弱化的理由：它是常用动词，可能出现在任意自由文本里
（`source_detail` 是用户可编辑字段，有人会把题干描述粘进来）。
实测那条例外（`变式1的推广`）本来带强词，**弱化它不丢召回**。

**真正的防误判主力是骨架前缀**：词表只管「这题声称自己是派生题」，
骨架才管「派生于谁」。两条必须同时满足。

**找根的优先级**：① 同前缀的**非变式**题（按录入时间最早的）→
② 同组变式里序号最小的（`变式1` 最接近原题）→ ③ 都没有就进 `unresolved`（**不硬凑**）。

**出题去重**（`QuizService.drawQuestions` 的 `dedupeVariantFamilies`，默认开）：
同一族只抽一道。这是整合变式的最终目的——**练迁移不练记忆**，同一道题抽三遍
测出来的是记忆力。`keepVariantRoot: true` 时优先抽变式（想练迁移时用）。

`dedupeFamilies` 的实现刻意拆成「**先算族 id → 每族选谁 → 按输入顺序过滤**」，
而不是两遍循环互相让位：后者我写了一版，`keepRoot:false` 时数量算错（3 而不是 2），
而且「与输入顺序无关」这个性质变成了靠运气。拆开之后它是结构性保证。

**Web**：`QuestionPanel` 里加 `VariantFamilyBlock`（折叠）。三种情形都要能说清：
自己是根 → 「本族有 N 道变式」；自己是变式 → 「原题是…」+ 同族其它；
**没有族 → 整块不渲染**（绝大多题如此）。不显示的话，去重行为看起来像丢了题。

`variant_of` **允许 PATCH**（含清空）：反填是机器推断、可能有错，
人必须能改掉。若只能由系统写，一次误判就永久留在库里。

**实机验证**（`verify-r61-variant-live.mjs`，21 断言）：真库检出 6 道 → 关联成 **3 个族**
（size 5/2/2）→ 幂等重跑不翻倍 → 单题查 role/root 正确 → **清理还原、不污染真库**。

### 全层验证（R61 最终）

| 脚本 | 结果 |
|---|---|
| `scripts/verify/run-r6-regression.mjs` | **26 套件全绿** |
| `scripts/test-question-order.ts` | 47/47 |
| `scripts/test-question-view.ts` | 102/102 |
| `scripts/test-relink.ts` | 52/52 |
| `scripts/test-paper-ingest.ts` | 54/54 |
| `scripts/test-variant.ts` | **63/63** |
| `scripts/verify-r61-p0.ts` | 真库 P0（source=24 / 未关联=18 / SQL≡JS 逐位相同） |
| `scripts/verify-r61-api.mjs` | **125/125** |
| `scripts/verify-r61-live.mjs` | 38/38 |
| `scripts/verify-r61-variant-live.mjs` | **21/21** |
| `scripts/verify-r61-fold-ui.mjs` | **21/21**（真实 Chrome：多选→归新卷→归已有卷→清理） |
| `scripts/verify-r61-ui.mjs` | 30/30（真实 Chrome） |

### 多选归卷 UI（`QuestionLibrary` 的 selectMode）

这是「卷只在录入时设置」的**配套件**：不给这个入口，存量 291 道散题永远进不了卷。
`多选归卷` 按钮 → 每题左侧勾选框 → 目标下拉（「＋ 新建卷…」或已有卷）→ 归卷。
`paper_order` 由**后端**顺序生成，前端不传（传了就会与已有题撞号）。

**归卷后的刷新是个坑**：必须**同时**刷「题列表」和「卷分组」。
只刷前者的话，下拉里的卷列表还是旧的 → 刚建的卷选不到 →
用户会再新建一张，卷越建越多（实测症状：「归卷成功」提示出现了，
但下一次想归入同一张卷时下拉里没有它）。用 `foldRefreshKey` 触发两处 effect。

### 本轮踩到的最后两个坑（都与测试卫生有关）

1. **往共享真库写数据的脚本，清理必须按标识扫、不能只信内存里的 id**。
   `verify-r61-fold-ui.mjs` 第一次跑时有条断言提前失败（下拉定位写错），
   `createdPapers` 还没 push 就被 `finally` 接走 → 留下一张测试卷 + 1 道归卷题
   → `test-question-view.ts` 的「散题池 = 291」变成 290 而**假红**。
   改成 finally 里按标题前缀 `R61 多选归卷测试卷` 扫全表兜底清理。
   **教训**：共享库上的集成测试，清理逻辑要与断言失败路径无关。

2. **`edit` 工具把 `goto` 吞进注释行**，导致整个脚本所有断言全红
   （页面根本没导航）。表现是「13 条全红、但两个服务器都健康」。
   这类错误的特征是**全红且第 1 条就红**——遇到这种形态先怀疑脚本本身
   （语法/导航/选择器），而不是怀疑功能。
   现在脚本里加了 `1-0 题库视图完成渲染` 这条前置断言，一旦页面没起来
   会直接指出来，而不是让后面 13 条一起红。

3. **Vite HMR 大改后可能发旧模块**（memory.md 早有记录，这次又踩）：
   UI 脚本现在用 `page.setCacheEnabled(false)` + `?v=<ts>` + 等「题库」标题出现。

### 仍未做（明确记录，不是遗漏）

- 卷内大题拖拽重排（后端 `paper_order` 编法已支持，缺 UI）。
- 多骨架视图（按卷 / 按知识点 / 按题型三骨架切换）。
- scope 子树集的内存缓存（当前每次查询现算递归 CTE；实测 291 题毫秒级，未到瓶颈）。
- 变式第三段（模型判定）：①② 段已覆盖真库全部 6 道，③ 留待有更多变式数据时做。

## 三.12、侧边对话「画可视化」超时与落库失败（2026-11-05）

> 症状：用户在侧边对话说「给 BGP 画一个 html 可视化方便理解」，点发送后转圈很久，最后没有可视化。
> 日志在 `chat_message`：`chat_a45f71a6b0154089` 里连着 3 条**只有 user、没有 assistant** 的消息
> （10:04 / 10:41 / 10:42 各催一次），三次全失败。

**拆出四层原因，每一层单独看都足以让这一轮白跑：**

### 1. 预算是硬瓶颈：推理模型把 4096 全烧在思维链上

侧边对话走 `loadVisionConfig()`（`LLM_VISION_MODEL=z-ai/glm-5.3-flash`），这是**推理模型**。
实测同一句提示词：

| 模型 | max_tokens | 耗时 | finish | content | reasoning |
|---|---|---|---|---|---|
| `z-ai/glm-5.3-flash`（推理） | 4096 | 112.1s | **length** | **0 字符** | **7474** |
| `nvidia/nemotron-3.5-bolt-e4b`（非推理） | 4096 | 57.6s | stop | **9671 字符** | 0 |

原来 `chatWithTools(... { maxTokens: 4096 })` 是给「讲解答疑」定的（那些回答几百 token 就够），
而一份自包含交互 HTML 要 2.6k~4k 输出 token——推理模型再叠思维链必然不够。
改：`MAX_OUTPUT_TOKENS` 默认 **16384**（`AGENT_MAX_OUTPUT_TOKENS` 可覆盖）。

### 2. 同预算下换模型才是正解：`wantsHeavyOutput` 分流

只调大预算治标不治本——推理模型会继续把预算烧完再交出空白。
新增 `wantsHeavyOutput(userText)`：用户明确要 HTML/可视化/代码时，这一轮改用
`loadVisualizeConfig()`（`LLM_VIZ_*`，默认非推理的 `nemotron-3.5-bolt-e4b`）。
判定**只做正向识别**（宁可漏判走推理模型、也不要误判把普通问答路由到弱模型），
且只看**本轮用户说的话**（第一轮问概念、第五轮才要图，这时才切）。

### 3. 300s 是 undici 的天花板，不是我们的超时

把超时设到 600s 后仍报 `fetch failed（UND_ERR_HEADERS_TIMEOUT）`——因为 **Node 内置 fetch
（undici）有自己的 `headersTimeout`，默认 300s，独立于 AbortSignal 生效、先到者胜**。
试过给全局 fetch 传 `dispatcher` 调大它，这个 Node 版本直接回 `UND_ERR_INVALID_ARG`
（`undici` 也不是本项目依赖，不能用 `setGlobalDispatcher`）。
所以改成**接受 300s 这个物理上限**：`fetchWithTimeout` 里把信号压到 290s，
让「我们自己的哨兵」先响，报错才是「请求超过 290000ms 没有响应」这种能看懂的话；
同时把 `UND_ERR_HEADERS_TIMEOUT` 翻译成超时而不是「请求失败」——
否则会去查 DNS、查代理、查防火墙，方向全错。
另外给 chat 的模型调用加**瞬时错误重试**（attempts 2）：一次没写完就再来一次。

### 4. 模型会发空参数、会把工具调用写成正文、还带畸形转义

日志里依次出现三种坏形态：
- `akg_knowledge {}` —— **完全空参数**，连 `action` 都没有。原报错「action 必须是 …」是纯否定，
  模型读完**直接放弃**并反问用户（`我还是需要您提供材料…`）。改成带「逐动作必填清单 +
  一个可照抄的例子」的报错，它会自己重试。另加 `inferAction`：只在**字段无歧义**时反推
  （`visualization_upsert`→update、`title+content`→create），推不出来才报错。
  **安全红线**：只给 `knowledge_id` 时绝不猜（那是最容易误删的组合），已单测覆盖。
- `{"action":"visualization_upsert","html":"…"}` —— 把**字段名当 action**。新增
  `rescueVisualizationCall`：参数里确实有完整 HTML 且会话有锚点时，就地改写成合法的
  `update + knowledge_id + visualization_upsert`。
- `<|"|>action<|"|>` —— 推理模型表示字符串的**私有记号**漏进了正式输出。危害不只是难看：
  它会**进入历史上下文**，之后每轮都带着这个坏形状。新增 `stripGlitchTokens` 清洗。

### 5. 最关键的一层：产物必须落进 `visualizations` 字段，不能留在聊天正文

**聊天正文只走 `MarkdownView`，`<script>` 不执行**——用户看到一坨源码，详情页里什么都没有。
所以新增**代码兜底**（`extractStandaloneHtml` + `salvageVisualization`）：
只在「用户明确要可视化」且「会话有锚点」的轮次，若最终文本里有一份**完整的、自包含的、
带交互的** HTML（`<!DOCTYPE`/`<html` 起、`</html>` 止、≥400B、有 script/canvas/svg/button、
无外链），就直接走**工具同一条写入路径**（`akg_knowledge` 的 `visualization_upsert`，
`response_mode: minimal`）落到锚点知识点，并把正文里那坨换成一句「已存到 X」。
片段/静态图/带外链的一律不认——那是假可视化，比没有更糟。

**另一个必须给的上下文**：锚点原先只注入「标题 + id + 子节点」，**没有正文**——
模型拿不到内容就只能反问「请提供材料」。现在注入**锚点正文前 1200 字**，
并明确写「用户让你针对这个知识点做可视化时，这段就是内容来源」。

### 验证

`scripts/test-chat-viz-landing.ts` **19/19**（连跑 3 次稳定）：用**主库**建锚点（`__viz_test__` 前缀，
测完自动 `remove`）、真实 HTTP 传输、真打模型，断言 HTML 真的进了 `visualizations`、
有交互、无外链、`content_hash` 不变、聊天正文不再含整份 HTML。
> 踩过的测试坑：① 用假 api 会返回空壳，模型合理地停下，测的就不是落库路径；
> ② 用临时库副本时，工具走真实 HTTP 服务读的是主库，模型会回「该知识点不存在」。
两者都会让人误判成产品 bug。

回归：`test-chat-tools` 33/33、`test-visualize` 53/53、`test-visualizations` 37/37、
`test-outline` 46、`test-services` 9/9、`test-neighborhood` 9/9、`test-references` 70/70、
`test-question-ops` 70/70、`test-field-ops` 48/48、parity 26/26、四包 typecheck 全 0。

**未做**：真正的解是**流式输出**（边生成边收，不让单次请求悬在 300s 上）。
在流式之前，290s 是这个环境的物理上限；长可视化偶尔仍可能顶到线，靠重试兜住。


---

## 三.13、R62 知识点手动删除：前端入口 + 影响面预检（2026-11-08）

### 起因

用户要求「项目允许在前端手动删除节点（子节点上移）」。核查发现**后端早就完整**：
`DELETE /api/knowledge/:id`（`routes.ts:636`）+ `knowledge.remove()`（`knowledge-service.ts:1899`）
——子节点上提到祖父、`?dry_run=true` 预检不落刀、软删（行保留 + `deleted_at`）、
`?migrate_relations_to=<id>` 删前迁关系、顶层节点删除时子节点变顶层。

**缺的全在前端**：详情页没有删除按钮；`api.ts` 的 `remove` 只传 id、**没暴露 `dry_run`**、
返回类型没带 `reparented_children`；`i18n.ts` 的 `'common.delete'` 定义了却**无人使用**
（说明曾有删除 UI，被移掉后文案留下）。唯一的删除入口在「未归档知识点」面板
（`WritePanel.tsx:591`），删的只是孤立点。

### 为什么不做成「裸按钮 + window.confirm」

删除的**核心副作用是「子节点上提到祖父」**。用户点之前无法预判这个后果，而它不可逆。
后端恰好提供了 `dry_run`，正好回答「点下去会发生什么」：

```
点「删除」→ dry_run 预检（不写库）→ 弹窗列出真实影响面 → 用户确认 → 真删
```

弹窗展示「将上提 N 个子节点、失效 M 条关系」+ **逐个列出子节点标题**（标题比 id 有意义）。
`window.confirm` 承载不了这份信息量，也无法被自动化断言。

### 两处真实竞态

1. **失焦保存打向已删节点**：用户改了正文 → 直接点删除，编辑器失焦触发 `PATCH`，
   而节点已被软删 → 后端 **404** → 前端 catch 弹「保存失败」+ 红色错误。
   **删除成功了却报错**，用户以为出问题了。
   处理：`deletingIdRef` 存**具体 id**（不是 boolean）——待删节点的保存直接不发；
   飞行中被删则静默丢弃。**不靠错误码猜**（真删之外的 404 照旧上报）。
   存 id 而非 boolean 的原因：删完 `setSelected(null)` 后 ref 仍留旧 id，
   但 `selected?.knowledge_id` 已是别的值，不会误伤后续正常节点的保存。
2. **过期预检响应又弹窗**：预检飞行中用户按 Esc/点取消，响应回来后弹窗**自己又弹出来**。
   处理：`deleteSeqRef` 序号令牌，过期响应作废。

另外 `Esc` 监听挂 **`window`** 而不是弹窗上——焦点可能还在正文编辑器里，挂弹窗上收不到。

### 两个互为因果的真 bug（本轮最有价值的部分）

**(a) `feedback` 是死的**：它原本只渲染在 `selected` 非空分支，而删除成功恰好
`setSelected(null)` → 切到 `!selected` 分支 → **「已删除 X，N 个子节点已上提」这句
唯一的结果反馈永远看不到**。这是在写验证脚本之前、由实现方自测抓到的。

**(b) 修好 (a) 之后 UI 断言 `[10]` 一度变红——这是真信号，不是回归**：
`[10]` 用 `document.body.innerText.includes(midTitle)` 判「详情区还在显示 mid」，
而反馈文案 **`已删除「<mid 标题>」，…` 本身含 mid 标题**。
**它之前能绿，纯粹是因为 (a) 那个 bug 让反馈没渲染出来。**
更麻烦的是它**间歇性**：`setFeedback()` 与 `await reload()` 之间有窗口，
抢在反馈渲染前判就绿、之后判就红——**同一份代码一次绿一次红**。
间歇性假阳性比稳定假红更危险：很容易被当成 flaky 而放过。

修法是**双判据**：
1. 文本判据**限定 `main.detail`**（不用 `body`：侧栏树、聊天面板也可能含该标题），
   并**克隆后移除 `.feedback`**，把反馈排除在判据之外；
2. **纯结构判据**（更硬）：`knowledge-delete` 按钮只存在于「有选中节点」那一支，
   它消失就说明详情区确实切走了——**完全不依赖任何文案**。

> **方法论：产品代码不要为了测试好写而改。**
> `App.tsx` 让「未选中」分支也渲染反馈是必须保留的正确设计（否则用户看不到结果），
> 该改的是断言。当时实现方一度想删掉那处渲染，被拦住了。

### 分工与契约

实现方（`frontend-delete`）与验证方（`verify-delete`）**并行**工作，靠一张
`data-testid` 契约表对齐（写进共享任务书，改名即验证失败）：
`knowledge-delete` / `delete-dialog` / `delete-impact` / `delete-children` /
`delete-confirm` / `delete-cancel`。选择器**只用 testid 不依赖文案**（文案要 i18n）。

**一个刻意的设计**：`delete-impact` 在 0 子 / 0 关系时**仍输出数字**
（「将上提 0 个子节点、失效 0 条关系。」），而不是切成纯文字「无影响」——
契约要求该元素含数字，切文字会让数字断言假红。另用一行单独补「无影响」说明。

`delete-dialog` **只在 dry_run 返回后才挂载**（`del.phase !== 'precheck'`）——
满足「弹窗出现即代表预检已返回」，否则预检期间那个空壳弹窗会让 `[3]` 假绿。

### 验证

| 脚本 | 结果 |
|---|---|
| `scripts/verify-r62-delete-ui.mjs` | **36/36**（真机 Chrome，连跑 3 次稳定） |
| `scripts/test-r62-delete-api.mjs` | **42/42**（真库副本 + `app.inject`） |
| `test-ingest` / `test-paper-ingest` / `test-question-order` | 332 / 58 / 47，全绿 |
| 四包 `tsc --noEmit` | 全 0 |

UI 脚本还带**第三态 `⚠️ 未测到`**：依赖前置条件的断言（如「编辑后删除是否报保存失败」），
若竞态压根没发生就不判绿（那是把没测伪装成测过）也不判红（不该罚实现），
而是老实报未测到。最终 0 条未测到（`[E1]` 确认 `patchSeen=true`，竞态真的发生了）。

### 变异测试（证明脚本不是空转）

- **UI 层**：注掉 `App.tsx` 的删除按钮 → 从 `[1]` 起连锁红。
- **API 层**：注掉 `reparentChildren` → `[4-1]/[5-3]/[5-2]/[7-2]` 4 条红；
  软删改硬删 → `[2-4]/[2-5]/[5-4]` 3 条红。
  > 硬删那次**第一次尝试不够格**：直接 `DELETE FROM knowledge` 会被外键约束挡住并抛错
  > → HTTP 500，**row 其实没删掉**，于是 `[2-4]`（行仍在）反而**绿**了。
  > 那测的是「外键挡住了硬删」，不是「硬删语义」。改成 `foreign_keys=OFF` + `DELETE`
  > 让硬删真的成功，才得到正确的红。**验证方主动放弃了第一次结果，没有拿它当证据。**

### 工具链教训（本轮新增，都是会静默出错的）

1. **变异测试还原绝不能用 `git checkout`**：它恢复的是 **HEAD** 版本，不是变异前版本。
   `App.tsx` 的 271 行实现尚未提交，`git checkout` 会把它们**整体删掉**；
   而且因为文件确实回到 HEAD 状态，`git diff` 会**无输出**——
   「`git diff` 干净」这条校验会**假绿通过**，看起来完美还原而实现已经没了。
   ⚠️ 我（Lead）第一版协议就是这么写的，**是验证方顶回来纠正的**。
   正确做法：变异前 `Copy-Item` 备份 → 还原时从备份拷回 →
   判据与**变异前哈希**比（不是与 HEAD 比），并确认 `git diff --stat` **非空**。
2. **并行跑同一个 UI 脚本会得到一片假红**：两实例互相删对方的被试数据、互相污染页面。
   实测并发时 **10/36**，铁证是 `[1]` 报「删除按钮不存在」，而同一次运行的
   `[10-结构]` 却报 `deleteBtnLeft=true`——**自相矛盾**。串行后连续 3 次 36/36。
   **UI 验证脚本必须串行跑**（脚本有锁，但锁只在启动时检测，两个几乎同时启动仍会都进）。
3. **读写竞争**：队友正在写文件时读到的是半成品。实测两次读到
   `Unexpected end of input` / `Unexpected token 'const'`，行数 774→782→811 在变。
   **行数/mtime 还在变时不要下结论**。
4. **别用 `body.innerText` 做「某内容是否还在」的判据**：页面上任何地方
   （反馈、侧栏、聊天）都可能含该文本。限定容器 + 剔除已知会含该文本的节点，或改用结构判据。
5. **前端改动在 3939 上不生效**：后端 3939 托管的是 `apps/web/dist` 里**已构建的 bundle**。
   UI 验证必须走 vite dev server（本轮 Lead 起在 **5199**，且要 `--host 127.0.0.1`——
   vite 默认只绑 `::1`，而既有脚本都用 `127.0.0.1`，不显式指定会连不上）。

### 未做（如实记录）

1. **`migrate_relations_to` 未接 UI**：`api.remove()` 已暴露该选项、类型完整，
   但详情页没有「把关系迁到某节点」的入口。删除时关系仍会失效（走后端死边语义），
   弹窗只做文字提示。**未实现、未验证。**
2. **软删无 undo 入口**，只靠弹窗文案告知「可在数据库层恢复」。
3. **真删请求在飞时点遮罩/取消不生效**（避免用户以为取消了但其实删了）；
   但 **Esc 在 deleting 阶段仍会关弹窗**——已知小不一致。
4. `delete-children` 只列**直接**子节点（与后端 `reparented_children` 口径一致；
   孙辈随父整体上提，不受影响）。
5. **en 文案只经机器断言**（非空 + 含英文），无母语者校对。
6. **未跑 `pnpm build` 生产构建**，只验 dev server + typecheck。
