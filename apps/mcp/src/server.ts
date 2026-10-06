// AtomKGraph MCP Server
// 架构约定：不直连数据库，全部经 HTTP API 调 server（薄客户端）。
// 使用 MCP SDK 低层 Server API（跨版本最稳）。

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { api, ApiError } from './client.js'

interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown>
}

const str = (desc: string) => ({ type: 'string', description: desc })

// ---------------------------------------------------------------------------
// 上下文友好的文本渲染
//
// 为什么不用 JSON：树形结构里 JSON 的键名（`"knowledge_id"`、`"children"`…）
// 与缩进空白会重复上千次，通常比数据本身还大。缩进文本用「层级前缀 + 名称」
// 表达同样的信息，体积约为 JSON 的 1/3～1/5。
// ---------------------------------------------------------------------------

/** 单个节点的尾注：标签 / 未归档 / 计数 / 截断提示。 */
function outlineSuffix(n: {
  child_count: number
  is_orphan?: true
  tags?: string[]
  truncated?: true
}): string {
  const parts: string[] = []
  if (n.tags && n.tags.length > 0) parts.push(`#${n.tags.join(' #')}`)
  if (n.is_orphan) parts.push('[未归档]')
  if (n.truncated) parts.push('…')
  return parts.length > 0 ? `  ${parts.join(' ')}` : ''
}

/**
 * 渲染骨架树为缩进文本。
 *
 * 例：
 * ```
 * 数学  #数学 (7)
 *   级数  (3)
 *     正项级数
 *     幂级数
 * ```
 * 叶子节点不重复标注子节点数（0 是默认值，省字符）；非叶子标出总数，
 * 让调用方知道「下面还有多少、是不是被截断了」。
 */
function renderOutlineText(o: {
  roots: Array<{
    id: string
    title: string
    child_count: number
    is_orphan?: true
    tags?: string[]
    truncated?: true
    children?: Array<{
      id: string
      title: string
      child_count: number
      is_orphan?: true
      tags?: string[]
      truncated?: true
      children?: unknown[]
    }>
  }>
  total_nodes: number
  returned_nodes: number
}): string {
  if (o.roots.length === 0) return '（知识图谱为空，或 rootId 不存在）'
  const lines: string[] = []
  const walk = (
    nodes: NonNullable<typeof o.roots[number]['children']>,
    depth: number,
  ): void => {
    const pad = '  '.repeat(depth)
    for (const n of nodes) {
      const count = n.child_count > 0 ? ` (${n.child_count})` : ''
      lines.push(`${pad}${n.title}${count}${outlineSuffix(n)}`)
      if (n.children) walk(n.children, depth + 1)
    }
  }
  walk(o.roots, 0)
  const footer =
    o.returned_nodes < o.total_nodes
      ? `\n\n共 ${o.total_nodes} 个知识点，本次返回 ${o.returned_nodes} 个。` +
        `如需更多：调大 depth / children，或用 filter 定位特定主题。`
      : `\n\n共 ${o.total_nodes} 个知识点，已全部列出。`
  return lines.join('\n') + footer
}

/** 渲染扁平骨架列表为文本（一行一个知识点）。 */
function renderBriefText(
  list: Array<{
    id: string
    title: string
    parent_id: string | null
    is_orphan: boolean
    tags: string[]
    content_length: number
  }>,
): string {
  if (list.length === 0) return '（知识图谱为空）'
  const lines = list.map((k) => {
    const tags = k.tags.length > 0 ? ` #${k.tags.join(' #')}` : ''
    const mark = k.is_orphan ? ' [未归档]' : ''
    const body = k.content_length === 0 ? ' [无讲解]' : ''
    return `${k.title}${tags}${mark}${body}  ${k.id}`
  })
  return `${lines.join('\n')}\n\n共 ${list.length} 个知识点。id 用于 akg_knowledge_detail / akg_update_knowledge。`
}

/** 工具清单：每个工具就是对 HTTP API 的一层薄封装。 */
export const TOOLS: ToolDef[] = [
  {
    name: 'akg_health',
    description: '检查 AtomKGraph 后端服务是否可用',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.health(),
  },
  {
    name: 'akg_create_knowledge',
    description:
      '创建原子知识点（自动分配图谱固定坐标）。parent_id 为空表示顶级节点；' +
      'is_orphan=true 表示先存为「未归档」孤立点（渐进式建树，不必立刻决定父节点）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('知识点名称（必填）'),
        content: str('详细讲解内容（Markdown）'),
        parent_id: str('父节点 ID，省略则为顶级'),
        is_orphan: {
          type: 'boolean',
          description: 'true = 存为未归档孤立点（进入未归档岛，后续可归位）；默认 false',
        },
        tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
        knowledge_type: {
          type: 'string',
          enum: ['mechanism', 'derivation', 'fact', 'argument', 'skill'],
          description: '知识形态',
        },
        difficulty: { type: 'number', description: '难度 1-5' },
        weight: { type: 'number', description: '权重（参与进度聚合）' },
      },
      required: ['title'],
    },
    handler: (a) => api.createKnowledge(a),
  },
  {
    name: 'akg_import_knowledge',
    description:
      '导入拆解（模块1）：把 Markdown/文本交给 AI 拆解为原子知识点树并入库。单次上限 200 个原子点。',
    inputSchema: {
      type: 'object',
      properties: {
        text: str('待拆解的教材/主题文本（必填）'),
        parent_id: str('可选，挂到已有父节点下'),
        tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
        source: { type: 'string', enum: ['import', 'dialog'], description: '来源标记，默认 import' },
      },
      required: ['text'],
    },
    handler: (a) => api.importKnowledge(a),
  },
  {
    name: 'akg_list_knowledge',
    description:
      '列出全部未删除的知识点（扁平数组，**含完整讲解正文**）。仅在确实需要全文时使用；' +
      '只想看结构请用 akg_knowledge_tree（不含正文，更省）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.listKnowledge(),
  },
  {
    name: 'akg_knowledge_tree',
    description:
      '浏览知识体系结构（骨架视图）。只返回节点名称/层级/子节点数/标签，不含讲解正文——' +
      '正文请用 akg_knowledge_detail 单独取。默认展开 2 层、每节点最多 20 个子节点，' +
      '可用 depth / children / filter / rootId 逐层下钻。',
    inputSchema: {
      type: 'object',
      properties: {
        rootId: str('可选，从指定节点开始看（默认从顶层根开始）'),
        depth: { type: 'number', description: '展开层数，默认 2；传 0 表示不限深度（慎用）' },
        children: { type: 'number', description: '每个节点最多返回的子节点数，默认 20；0 = 不限' },
        filter: str('可选，标题关键词过滤（大小写不敏感）：只返回标题命中的节点及其祖先链'),
        format: {
          type: 'string',
          enum: ['text', 'json'],
          description: '输出格式，默认 text（更省）；json 便于程序化处理',
        },
      },
      required: [],
    },
    handler: async (a) => {
      const o = await api.knowledgeOutline({
        rootId: a.rootId as string | undefined,
        maxDepth: a.depth as number | undefined,
        maxChildren: a.children as number | undefined,
        filter: a.filter as string | undefined,
      })
      return a.format === 'json' ? o : renderOutlineText(o)
    },
  },
  {
    name: 'akg_knowledge_skeleton',
    description:
      '扁平列出全部知识点的骨架信息（id/标题/父节点/标签/正文长度），用于快速扫描全图谱。' +
      '同样不含讲解正文。要层级结构用 akg_knowledge_tree，要正文用 akg_knowledge_detail。',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['text', 'json'], description: '默认 text' },
      },
      required: [],
    },
    handler: async (a) => {
      const list = await api.knowledgeBrief()
      return a.format === 'json' ? list : renderBriefText(list)
    },
  },
  {
    name: 'akg_knowledge_detail',
    description: '获取单个知识点详情（含关联关系与标签）',
    inputSchema: {
      type: 'object',
      properties: { knowledge_id: str('知识点 ID') },
      required: ['knowledge_id'],
    },
    handler: (a) => api.knowledgeDetail(a.knowledge_id as string),
  },
  {
    name: 'akg_knowledge_path',
    description:
      '从指定知识点向上回溯到根的路径（面包屑）。只返回标题与 id，不含正文。',
    inputSchema: {
      type: 'object',
      properties: { knowledge_id: str('知识点 ID') },
      required: ['knowledge_id'],
    },
    handler: async (a) => {
      const path = (await api.knowledgePath(a.knowledge_id as string)) as Array<{
        knowledge_id: string
        title: string
      }>
      return {
        path: path.map((k) => ({ id: k.knowledge_id, title: k.title })),
        text: path.map((k) => k.title).join(' > '),
      }
    },
  },
  {
    name: 'akg_update_knowledge',
    description: '更新知识点字段（会自动累加 edit_count）',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_id: str('知识点 ID'),
        title: str('新标题'),
        content: str('新内容'),
        tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组（整体替换，传空数组即清空标签）' },
        difficulty: { type: 'number' },
        weight: { type: 'number' },
      },
      required: ['knowledge_id'],
    },
    handler: ({ knowledge_id, ...patch }) => api.updateKnowledge(knowledge_id as string, patch),
  },
  {
    name: 'akg_delete_knowledge',
    description: '软删除知识点（可追溯、可恢复）',
    inputSchema: {
      type: 'object',
      properties: { knowledge_id: str('知识点 ID') },
      required: ['knowledge_id'],
    },
    handler: (a) => api.deleteKnowledge(a.knowledge_id as string),
  },
  {
    name: 'akg_answer',
    description: '记录一次答题（grade 0-5），返回新的 SM-2 状态、掌握度与下次复习时间',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_id: str('知识点 ID'),
        grade: { type: 'number', description: 'SM-2 评分 0-5（<3 视为答错）' },
        question_id: str('可选，关联题目 ID'),
        duration: { type: 'number', description: '可选，耗时（秒）' },
      },
      required: ['knowledge_id', 'grade'],
    },
    handler: (a) =>
      api.answer(a.knowledge_id as string, {
        grade: a.grade as number,
        questionId: a.question_id as string | undefined,
        duration: a.duration as number | undefined,
      }),
  },
  {
    name: 'akg_due_reviews',
    description: '获取当前到期的复习队列',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最大返回条数，默认 50' } },
      required: [],
    },
    handler: (a) => api.dueReviews(a.limit as number | undefined),
  },
  {
    name: 'akg_complete_review',
    description: '将某条复习项标记为已完成',
    inputSchema: {
      type: 'object',
      properties: { queue_id: str('复习队列项 ID') },
      required: ['queue_id'],
    },
    handler: (a) => api.completeReview(a.queue_id as string),
  },
  {
    name: 'akg_progress',
    description: '获取全部知识点的聚合掌握度（自底向上加权，0-100）',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.progress(),
  },
  {
    name: 'akg_weak_points',
    description: '列出薄弱知识点（聚合掌握度低于阈值）',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.weakPoints(),
  },
  {
    name: 'akg_create_tag',
    description: '创建分层标签（parent_tag_id 省略则为顶级）',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('标签名（必填）'),
        parent_tag_id: str('父标签 ID'),
        description: str('标签说明'),
      },
      required: ['name'],
    },
    handler: (a) => api.createTag(a),
  },
  {
    name: 'akg_tag_tree',
    description: '以树形结构返回标签体系',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.tagTree(),
  },
  {
    name: 'akg_knowledge_revisions',
    description: '获取某知识点的历史版本列表（最近优先，含每版快照）',
    inputSchema: {
      type: 'object',
      properties: { knowledge_id: str('知识点 ID') },
      required: ['knowledge_id'],
    },
    handler: (a) => api.knowledgeRevisions(a.knowledge_id as string),
  },
  {
    name: 'akg_rollback_knowledge',
    description: '把知识点回滚到指定历史版本（回滚前会先存当前状态为新版本）',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_id: str('知识点 ID'),
        revision_id: str('目标历史版本 ID'),
      },
      required: ['knowledge_id', 'revision_id'],
    },
    handler: (a) => api.rollbackKnowledge(a.knowledge_id as string, a.revision_id as string),
  },
  {
    name: 'akg_create_question',
    description: '创建习题并关联一个或多个知识点（多对多）',
    inputSchema: {
      type: 'object',
      properties: {
        content: str('题干（必填）'),
        type: { type: 'string', enum: ['judge', 'single', 'multiple', 'short'] },
        options: { type: 'array', items: { type: 'string' }, description: '选择题选项（非选择题省略）' },
        answer: str('答案（选择题存选项字母，如 A 或 ABC）'),
        analysis: str('解析'),
        difficulty: { type: 'number' },
        relate_knowledge_ids: { type: 'array', items: { type: 'string' } },
        diagnosis_hint: str('错因预判：学生若答错，大概率是哪个误区'),
        pitfall: str('易错点提醒'),
      },
      required: ['content'],
    },
    handler: (a) => api.createQuestion(a),
  },
  {
    name: 'akg_create_relation',
    description: '建立知识点之间的关联（前置/相关/易混）。同向同类型幂等。',
    inputSchema: {
      type: 'object',
      properties: {
        source_id: str('源知识点 ID'),
        target_id: str('目标知识点 ID'),
        relation_type: {
          type: 'string',
          enum: ['prerequisite', 'related', 'confusable'],
          description: '默认 related',
        },
      },
      required: ['source_id', 'target_id'],
    },
    handler: (a) => api.createRelation(a),
  },
  {
    name: 'akg_quiz_answer',
    description:
      '作答并批改（模块4）：客观题自动判分并更新掌握度；答错自动进错题集。简答题不可自动判分。',
    inputSchema: {
      type: 'object',
      properties: {
        question_id: str('题目 ID（必填）'),
        answer: str('用户作答内容（必填）'),
        duration: { type: 'number', description: '可选，作答耗时（秒）' },
      },
      required: ['question_id', 'answer'],
    },
    handler: (a) => api.quizAnswer(a),
  },
  {
    name: 'akg_wrong_set',
    description: '错题集：列出答错过的题目（按最近错误时间倒序，含错误次数）',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.wrongSet(),
  },
  {
    name: 'akg_draw_questions',
    description: '按知识点集合随机抽题（可选按难度上限过滤）',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_ids: { type: 'array', items: { type: 'string' }, description: '知识点 ID 数组（必填）' },
        count: { type: 'number', description: '抽取数量，默认 10' },
        max_difficulty: { type: 'number', description: '可选，难度上限 1-5' },
      },
      required: ['knowledge_ids'],
    },
    handler: (a) =>
      api.drawQuestions({
        knowledgeIds: a.knowledge_ids as string[],
        count: a.count as number | undefined,
        maxDifficulty: a.max_difficulty as number | undefined,
      }),
  },
  {
    name: 'akg_search',
    description: '向量语义搜索知识点（需配置 embedding API key；未配置时返回 503）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('自然语言查询（必填）'),
        limit: { type: 'number', description: '返回条数，默认 10' },
      },
      required: ['query'],
    },
    handler: (a) => api.search(a.query as string, a.limit as number | undefined),
  },
  {
    name: 'akg_reindex',
    description: '重建全部知识点的向量索引（缓存重建，需 embedding API key）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.reindex(),
  },
  {
    name: 'akg_question_search',
    description: '向量语义搜题（R6）：按自然语言查最相近的题目（需 embedding API key）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('自然语言查询（必填）'),
        limit: { type: 'number', description: '返回条数，默认 10' },
      },
      required: ['query'],
    },
    handler: (a) => api.questionSearch(a.query as string, a.limit as number | undefined),
  },
  {
    name: 'akg_reindex_questions',
    description: '重建全部题目的向量索引（缓存重建，需 embedding API key）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: () => api.reindexQuestions(),
  },
  {
    name: 'akg_auto_link',
    description:
      '手动触发某知识点与语义相近题目的自动关联（R6），返回新增关联数。向量索引需已就绪。',
    inputSchema: {
      type: 'object',
      properties: { knowledge_id: str('知识点 ID（必填）') },
      required: ['knowledge_id'],
    },
    handler: (a) => api.autoLinkKnowledge(a.knowledge_id as string),
  },
  {
    name: 'akg_draft_create',
    description:
      '缓存区（R1）：把一段未处理的原始材料存入草稿区（不触发拆解）。适合从其他对话/来源粘贴的、跨学科或格式混乱的文本。',
    inputSchema: {
      type: 'object',
      properties: {
        content: str('原始材料（Markdown，必填）'),
        title: str('可选标题（缺省时由内容首行推导）'),
        note: str('可选备注'),
      },
      required: ['content'],
    },
    handler: (a) => api.createDraft(a),
  },
  {
    name: 'akg_draft_list',
    description: '缓存区（R1）：列出草稿。status 可选 active（活动）/ archived（归档区）；省略则全部。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'archived'], description: '过滤状态，省略返回全部' },
      },
      required: [],
    },
    handler: (a) => api.listDrafts(a.status as 'active' | 'archived' | undefined),
  },
  {
    name: 'akg_draft_get',
    description: '缓存区（R1）：读取单条草稿全文（含处理结果摘要），供 AI 直接消费材料内容。',
    inputSchema: {
      type: 'object',
      properties: { draft_id: str('草稿 ID（必填）') },
      required: ['draft_id'],
    },
    handler: (a) => api.getDraft(a.draft_id as string),
  },
  {
    name: 'akg_draft_update',
    description: '缓存区（R1）：编辑草稿内容/标题/备注。',
    inputSchema: {
      type: 'object',
      properties: {
        draft_id: str('草稿 ID（必填）'),
        content: str('新内容'),
        title: str('新标题'),
        note: str('新备注'),
      },
      required: ['draft_id'],
    },
    handler: ({ draft_id, ...patch }) => api.updateDraft(draft_id as string, patch),
  },
  {
    name: 'akg_draft_process',
    description:
      '缓存区（R1）：处理草稿——用固定模型 + 固定拆解规范把材料拆解为原子知识点树并直接入库（无审核环节）。多学科由 AI 自动判断；parent_id 省略则建为顶级。',
    inputSchema: {
      type: 'object',
      properties: {
        draft_id: str('草稿 ID（必填）'),
        parent_id: str('可选，挂到已有父节点下；省略则由 AI 自行判断'),
        tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
      },
      required: ['draft_id'],
    },
    handler: ({ draft_id, ...payload }) => api.processDraft(draft_id as string, payload),
  },
  {
    name: 'akg_draft_archive',
    description: '缓存区（R1）：归档草稿（移出活动区，材料保留，可再转回或重新处理）。',
    inputSchema: {
      type: 'object',
      properties: { draft_id: str('草稿 ID（必填）') },
      required: ['draft_id'],
    },
    handler: (a) => api.archiveDraft(a.draft_id as string),
  },
  {
    name: 'akg_draft_unarchive',
    description: '缓存区（R1）：把归档区草稿转回活动区。',
    inputSchema: {
      type: 'object',
      properties: { draft_id: str('草稿 ID（必填）') },
      required: ['draft_id'],
    },
    handler: (a) => api.unarchiveDraft(a.draft_id as string),
  },
  {
    name: 'akg_draft_delete',
    description: '缓存区（R1）：删除草稿（材料已入库或不再需要）。',
    inputSchema: {
      type: 'object',
      properties: { draft_id: str('草稿 ID（必填）') },
      required: ['draft_id'],
    },
    handler: (a) => api.deleteDraft(a.draft_id as string),
  },
  {
    name: 'akg_record_read',
    description:
      '阅读计数（R5）：记录一次知识点阅读。打开详情页即计入（每小时冷却一次，防刷）；可选回传本次停留秒数（始终累加）。',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_id: str('知识点 ID（必填）'),
        duration_sec: { type: 'number', description: '可选，本次停留秒数' },
      },
      required: ['knowledge_id'],
    },
    handler: (a) => api.recordRead(a.knowledge_id as string, a.duration_sec as number | undefined),
  },
  {
    name: 'akg_comment_list',
    description:
      '评论区（R4）：列出某知识点或题目的模拟学生评论。status 可选 open（待处理）/ adopted（已采纳）/ dismissed（已忽略）。',
    inputSchema: {
      type: 'object',
      properties: {
        target_type: { type: 'string', enum: ['knowledge', 'question'], description: '目标类型' },
        target_id: str('目标 ID（知识点或题目）'),
        status: { type: 'string', enum: ['open', 'adopted', 'dismissed'], description: '可选状态过滤' },
      },
      required: ['target_type', 'target_id'],
    },
    handler: (a) =>
      api.comments(a.target_type as 'knowledge' | 'question', a.target_id as string, a.status as string | undefined),
  },
  {
    name: 'akg_comment_generate',
    description:
      '评论区（R4）：让 AI 扮演若干学生角色，对某知识点/题目提问挑刺，暴露讲解不足。只生成「评论 + 优化建议」，不自动修改 content。',
    inputSchema: {
      type: 'object',
      properties: {
        target_type: { type: 'string', enum: ['knowledge', 'question'], description: '目标类型' },
        target_id: str('目标 ID（知识点或题目）'),
        count: { type: 'number', description: '生成几条（默认 3，最多 5 个预设角色）' },
      },
      required: ['target_type', 'target_id'],
    },
    handler: (a) => api.generateComments(a),
  },
  {
    name: 'akg_comment_add',
    description: '评论区（R4）：人工新增一条评论（source=manual，预留真人社区）。',
    inputSchema: {
      type: 'object',
      properties: {
        target_type: { type: 'string', enum: ['knowledge', 'question'] },
        target_id: str('目标 ID'),
        content: str('评论正文（必填）'),
        role: str('角色名（可选，默认「我」）'),
        suggestion: str('优化建议（可选）'),
      },
      required: ['target_type', 'target_id', 'content'],
    },
    handler: (a) => api.addComment(a),
  },
  {
    name: 'akg_comment_update',
    description:
      '评论区（R4）：更新评论。「采纳建议」= 把 status 置为 adopted（不自动改 content，改动仍走 akg_update_knowledge 以留存历史版本）。',
    inputSchema: {
      type: 'object',
      properties: {
        comment_id: str('评论 ID（必填）'),
        status: { type: 'string', enum: ['open', 'adopted', 'dismissed'], description: '新状态' },
        content: str('修正后的评论正文'),
        suggestion: str('修正后的建议'),
      },
      required: ['comment_id'],
    },
    handler: ({ comment_id, ...patch }) => api.updateComment(comment_id as string, patch),
  },
  {
    name: 'akg_comment_delete',
    description: '评论区（R4）：删除一条评论。',
    inputSchema: {
      type: 'object',
      properties: { comment_id: str('评论 ID（必填）') },
      required: ['comment_id'],
    },
    handler: (a) => api.deleteComment(a.comment_id as string),
  },
]

/** 构建 MCP 服务器实例（可注入以便测试）。 */
export function createMcpServer(): Server {
  const server = new Server(
    { name: 'atomkgraph', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name)
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未知工具: ${req.params.name}` }],
      }
    }
    try {
      const result = await tool.handler((req.params.arguments ?? {}) as Record<string, unknown>)
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? `后端返回 ${err.status}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err)
      return { isError: true, content: [{ type: 'text', text: msg }] }
    }
  })

  return server
}

/** 以 stdio 传输启动（供 MCP 客户端拉起）。 */
export async function runStdio(): Promise<void> {
  const server = createMcpServer()
  await server.connect(new StdioServerTransport())
}
