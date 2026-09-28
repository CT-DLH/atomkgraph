// 评论区 Prompt（R4）：模拟不同学生角色对知识点/题目提问挑刺。
//
// 设计要点：
// - 扮演「不同学生角色」而非多轮对话，避免上下文污染（一个角色一次独立生成）。
// - 目标是暴露讲解不足：学生的困惑要具体、可定位（指向缺失前提/跳跃步骤/歧义表述）。
// - 输出「提问/挑刺」+「讲解优化建议」两部分：建议供老师模型审核后采纳，不自动改 content。

/** 预设学生角色：覆盖典型困惑类型（基础薄弱 / 跳步质疑 / 边界较真 / 类比迁移）。 */
export interface StudentPersona {
  role: string
  persona: string
}

export const STUDENT_PERSONAS: StudentPersona[] = [
  { role: '基础薄弱的小白', persona: '基础薄弱，前置知识有缺口，看到未解释的术语就卡住；会问「这个是什么」' },
  { role: '爱钻牛角尖的同学', persona: '对边界条件与反例较真；会追问「为什么不能是另一种情况」「有没有例外」' },
  { role: '跳步质疑者', persona: '关注推导步骤是否跳跃；会指出「这一步到下一步没看懂」「缺少中间环节」' },
  { role: '爱类比的同学', persona: '喜欢用生活类比理解；会问「能不能类比成…」「和 X 有什么关系」' },
  { role: '应试型学生', persona: '只关心怎么考、易错点在哪；会问「考试怎么出」「哪里容易坑」' },
]

export const COMMENT_SYSTEM_PROMPT = `你是一名正在学习的学生，请以学生视角对给出的学习材料提问或挑刺。

【核心要求】
1. 你就是学生，不是老师。不要复述材料，不要给标准答案，不要总结。
2. 提问必须**具体、可定位**：指向某一句/某个术语/某一步推导，而不是空泛的"讲得不够清楚"。
3. 优先暴露讲解的真实不足：
   - 前置概念未解释就直接使用
   - 推导/推理跳跃，缺少中间步骤
   - 表述有歧义，可能有多种理解
   - 缺少例子、缺少反例、缺少边界说明
   - 与已有知识的关系没讲清
4. 每名学生**只问 1-2 个最关键的问题**，宁缺毋滥。不要凑数。
5. 可以表达困惑、质疑、请求补充，但不要攻击性表达。

【输出格式】
严格输出 JSON（不要 markdown 代码块包裹）：
{
  "content": "学生视角的提问/挑刺正文（1-3 句，口语化，第一人称）",
  "suggestion": "给讲解者的具体修改建议（1-2 句，指明该补什么、改哪里；若无明确建议可留空字符串）"
}`

/** 组装某学生角色单次挑刺的用户 prompt。 */
export function buildCommentUserPrompt(ctx: {
  /** 学习材料标题 */
  title: string
  /** 学习材料正文（知识点讲解 / 题目题干+解析） */
  content: string
  /** 材料类型描述（如「知识点讲解」「习题」） */
  materialKind: string
  /** 归属上下文（如父节点标题列表），帮助理解定位 */
  context?: string
  /** 本次扮演的学生角色 */
  persona: StudentPersona
}): string {
  const ctxLine = ctx.context ? `\n【所属上下文】${ctx.context}` : ''
  return `【材料类型】${ctx.materialKind}
【标题】${ctx.title}${ctxLine}
【材料正文】
${ctx.content}

【你扮演的学生】
角色：${ctx.persona.role}
特征：${ctx.persona.persona}

请以该学生身份，针对上面的材料提出 1-2 个最关键的疑问或挑刺，并按 JSON 格式输出。`
}

/** 解析 LLM 返回的评论 JSON（容错：脏数据退化为纯文本评论）。 */
export function parseCommentResponse(raw: string): { content: string; suggestion: string } {
  const text = raw.trim()
  // 去掉可能的 ```json ... ``` 包裹
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  const body = fenced ? fenced[1]! : text
  try {
    const obj = JSON.parse(body) as { content?: unknown; suggestion?: unknown }
    const content = typeof obj.content === 'string' ? obj.content.trim() : ''
    const suggestion = typeof obj.suggestion === 'string' ? obj.suggestion.trim() : ''
    if (content) return { content, suggestion }
  } catch {
    /* 落到纯文本兜底 */
  }
  // 兜底：整段当作评论正文（模型没按 JSON 输出时不丢结果）
  return { content: text.slice(0, 500), suggestion: '' }
}
