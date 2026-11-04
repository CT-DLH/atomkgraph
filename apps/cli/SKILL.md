---
name: atomkgraph
description: 通过 akg CLI 操作 AtomKGraph 原子知识图谱学习系统——建知识点、看树、导入拆解、题库练习、答题、查复习队列与掌握度。当用户提到「知识图谱」「知识点」「AtomKGraph」「复习」「掌握度」「SM-2」「题库」「错题」或要求构建/查询本地知识库时使用。
---

# AtomKGraph（akg CLI）

本地优先的原子知识图谱学习系统。**所有操作经 HTTP API**（默认 `http://127.0.0.1:3939`），CLI 不直连数据库。

## 前置：确认后端在跑

```bash
# 检查（若失败，先启动后端）
akg health
# 启动后端（SQLite 唯一写入进程，必须常驻）
pnpm --filter @atomkgraph/server dev
```

## 调用方式

在项目根 `D:/work/project/knowledge_map/atomkgraph` 下执行。二选一：

```bash
# 方式 A：pnpm 脚本（推荐，跨平台稳定）
pnpm --filter @atomkgraph/cli akg -- tree --human

# 方式 B：tsx 直跑
npx tsx apps/cli/src/index.ts tree --human
```

环境变量 `AKG_API_BASE` 可指向别的后端。

## 命令速查

### 知识库
| 命令 | 说明 |
|------|------|
| `akg health` | 后端可用性 |
| `akg tree [--root <id>] [--human]` | 树视图（默认 JSON，`--human` 为缩进列表） |
| `akg list` | 全部知识点（扁平） |
| `akg get <id>` | 详情（含关联关系与标签） |
| `akg path <id>` | 面包屑（到根的路径） |
| `akg add --title T [--parent P] [--content C] [--type mechanism\|derivation\|fact\|argument\|skill] [--difficulty 0-1] [--weight N] [--tags id1,id2]` | 新建（**自动分配图谱固定坐标**）。难度系数 0-1，**越大越简单** |
| `akg update <id> [--title T] [--content C] [--difficulty N] [--weight N]` | 更新（自动累加 edit_count） |
| `akg rm <id>` | 软删除（可追溯） |
| `akg import <file.md> [--parent P] [--tags id1,id2]` | 导入 Markdown，AI 拆解为原子知识点树入库（依赖在线 LLM） |

### 学习 / 复习
| 命令 | 说明 |
|------|------|
| `akg answer <id> --grade 0-5 [--question qid] [--duration 秒]` | 记录答题，返回新 SM-2 状态 + 掌握度 + 下次复习时间 |
| `akg due [--limit 50]` | 到期复习队列 |
| `akg done <queueId>` | 标记复习完成 |
| `akg progress` | 全部节点聚合掌握度（0-100） |
| `akg weak` | 薄弱知识点列表 |
| `akg search <query> [--limit N]` | 向量语义搜索（需 embedding key） |
| `akg reindex` | 重建向量索引（缓存重建） |

### 标签 / 题目 / 关系
| 命令 | 说明 |
|------|------|
| `akg tag-add --name N [--parent P] [--desc D]` | 建标签（分层树） |
| `akg tag-tree` | 标签树 |
| `akg q-add --content C [--relate id1,id2] [--answer A] [--type single] [--analysis 解析]` | 建题目并关联知识点 |
| `akg rel-add --from A --to B [--type prerequisite\|related\|confusable]` | 建关联（**幂等**） |

### 题库练习（模块4）
| 命令 | 说明 |
|------|------|
| `akg quiz-answer <questionId> --answer A [--duration 秒]` | 作答并批改；客观题自动判分并更新掌握度，答错进错题集 |
| `akg wrong-set` | 错题集（按最近错误时间倒序，含错误次数） |
| `akg draw --knowledge id1,id2 [--count N] [--min-score-rate 0-1]` | 按知识点集合随机抽题（`--min-score-rate` 为得分期望比例下限） |

> `quiz-answer` 与 `answer` 的区别：`answer` 直接对知识点打 SM-2 分（0-5）；`quiz-answer` 是对**题目**作答，由题型自动判分再换算成 grade，适合客观题练习。简答题（short）不可自动判分。

## 典型工作流

### 1. 建知识体系
```bash
ROOT=$(akg add --title "操作系统" --type mechanism | jq -r .knowledge_id)
akg add --title "进程管理" --parent $ROOT
akg add --title "内存管理" --parent $ROOT
akg tree --human
```

### 2. 出题 + 答题闭环
```bash
akg q-add --content "进程和线程的区别？" --relate $ROOT
akg answer $ROOT --grade 5      # 答对
akg answer $ROOT --grade 1      # 答错（间隔重置）
akg due                          # 看该复习什么
akg progress                     # 看掌握度
```

### 3. 找薄弱点
```bash
akg weak | jq -r '.[] | "\(.score)\t\(.title)"'
```

### 4. 题库练习闭环
```bash
akg draw --knowledge $ROOT --count 5      # 按知识点抽 5 题
akg quiz-answer q_abc --answer A           # 作答（客观题自动批改）
akg wrong-set                              # 看错题集
```

### 5. 导入 Markdown 构建
```bash
akg import chapter1.md --parent $ROOT      # AI 拆解为原子知识点树入库
akg tree --human
```

## 关键约定（务必遵守）

1. **后端必须先启动**——`akg health` 失败时不要盲目重试，先起 server。
2. **输出为 JSON**，便于解析；需要人读时加 `--human`（仅 `tree` 支持）。
3. **答题 grade 用 SM-2 的 0-5 分制**：`<3` 视为答错（重置间隔为 1 天），`>=3` 答对（间隔增长 1→6→16→45…）。
4. **关系两端必须都是知识点 ID**（`kn_*`），不能传标签 ID——`relation` 表有外键约束。
5. **删除是软删除**：写 `deleted_at`，数据可恢复，之后 `get` 返回 404。
6. **新建知识点会自动分配永久固定坐标**（黄金角螺旋 O(n) 布局），不要手工设坐标。
7. `--tags` / `--relate` 接受**逗号分隔**的 ID 列表。
8. 掌握度聚合规则：有自身答题记录 = 0.3×自身 + 0.7×子节点加权；无 = 1.0×子节点加权。
9. 知识形态 `--type` 建议：计算机→`mechanism`，数学→`derivation`，文科→`argument`，常识→`fact`。
10. 断网时 AI 拆解/出题不可用（依赖在线 API），但**已有数据的读写仍可用**。
11. **讲解生成 / 历史版本**：CLI 暂无对应命令，经 HTTP 调 `POST /api/knowledge/:id/explain[/save]`、`GET /api/knowledge/:id/revisions`、`POST /api/knowledge/:id/rollback/:revisionId`；Web 有对应 UI。

## 排错

| 现象 | 原因 / 处理 |
|------|------|
| `无法连接后端 ...` | server 未启动 → `pnpm --filter @atomkgraph/server dev` |
| `后端返回 404` | 知识点不存在或已软删除 |
| `后端返回 500` | 常见于关系两端传了非知识点 ID（外键约束） |
| `缺少必填参数 --xxx` | 检查命令参数 |
| `未知命令` | `akg help` 看完整用法 |
