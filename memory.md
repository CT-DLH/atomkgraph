# AtomKGraph 项目记忆

> 项目根：`D:/work/project/knowledge_map/atomkgraph`
> 唯一事实源：`AtomKGraph项目计划书.md`（v0.7）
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
- **标签多学科**：Phase 1 的 `tag-repo`（分层标签树 + `findAncestors`）已具备，多学科组织直接可用
- **未做**：PDF/Word/飞书解析（计划书列为 2-4 周长期维护负担，待实际需求时做）；多人协作接口预留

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
- **MCP 现 23 个工具**（原 17，Phase 2/3 陆续加题库/图谱/导入/搜索）。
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

## 七、工具链教训

- **Vite dev server 缓存**：改代码后页面不更新（本会话遇到 3 次：theme-toggle 按钮、复习面板、i18n）。解决：`pnpm dev --force` 重启清缓存。
- **file_edit 偶发静默失败**：StatsService 导出、路由端点、memory 更新曾静默不生效。编辑后务必验证。
- **验证写后读须串行**：并行发 DB 读取和浏览器保存会造成竞态假阴性。
- **导入含大量 $ / \ 的内容**：走脚本直调 API，避开 shell 转义。
- **git 提交信息含路径**：用 `git commit -F <file>`，避开 MSYS 路径转换。
- **tsx watch 可能卡住**：`pnpm --filter @atomkgraph/server dev` 的 tsx watch 偶发不监听，改用 `npx tsx <绝对路径>/src/index.ts` 异步启动更稳。
- **两个数据库文件隐患**：项目根曾有误生成的空 `data/atomkgraph.db`；已修复 DB 路径为基于文件位置，并删除根目录空库。
- **embedding 模型需看输入类型约定**：NVIDIA/E5/BGE 等常需 `query:`/`passage:` 前缀或 `input_type` 参数，否则检索区分度极低。
