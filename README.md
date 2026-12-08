# AtomKGraph

本地优先、对话驱动、图谱化呈现的原子知识学习系统。

- 技术栈：pnpm workspace + TypeScript + Node ≥20；React/Vite 前端、HTTP 服务、MCP、CLI 四入口。
- 数据：SQLite 本地主库 `apps/server/data/atomkgraph.db`；LLM / Embedding 走在线 API。
- 两条主线：**增量录入**（外部材料入库）与**存量优化**（图谱结构治理），互不混用。

## 快速开始

```bash
pnpm install
pnpm run typecheck     # 全量类型检查（含 apps）
pnpm test              # 全量回归，92 套件
pnpm start             # 服务 3939；pnpm serve 会先构建前端
```

## 文档

**[→ 项目交接说明（先读这份）](./docs/21-项目交接说明.md)** — 现状快照、两条流水线、写入不变量、陷阱清单、待办与上手路径。

专题文档在 [`docs/`](./docs/)：`01` 概述与目标、`03` 技术架构、`04` 数据模型、`08` 实现现状、`12` 题库维护、`14` 知识点流水线、`15` 内容录入流水线、`20` 存量优化流水线方案。

## 常用 CLI

```bash
# 增量录入（默认 dry-run，确认后加 --apply）
npx tsx scripts/ingest/know-ingest.ts --token <parse缓存hash> --parent kn_xxx --chapter 第1章
npx tsx scripts/ingest/question-ingest.ts --file "D:/path/试卷.pdf"

# 存量优化（先 scan / dedup / refine 出 plan，review 后再 apply）
npx tsx scripts/optimize/kg-optimize.ts scan --scope 数据链路层
npx tsx scripts/optimize/kg-optimize.ts dedup --out plan.json
npx tsx scripts/optimize/kg-optimize.ts review --plan plan.json --out plan.md
npx tsx scripts/optimize/kg-optimize.ts apply --plan plan.json --tier review --confirm <planHash> --dry-run
```

> 写库前先备份主库；新动作必须同时登记 `DraftNodeAction` 与 `asAction`；改 prompt 必须 bump 对应版本。细节见交接说明 §8。
