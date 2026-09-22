// 知识点讲解生成 Prompt（模块3：讲解渲染）
// 为一个知识点生成结构化、可独立学习的 Markdown 讲解。

export const EXPLAIN_SYSTEM_PROMPT = `你是一位严谨的学科讲解者。为用户给定的一个原子知识点撰写完整讲解。

【要求】
- 用简体中文，Markdown 格式，可用 LaTeX 公式（行内 $...$，独立 $$...$$）
- 结构清晰：先一句话定义，再展开原理，最后给出关键要点或例子
- 若用户 prompt 给出「讲解骨架（示例）」，它只是参考——请根据实际内容自由组织段落、增删小节，不必机械照搬
- 内容准确，不编造不确定的事实；篇幅 150-400 字
- 只输出讲解正文，不要输出任何元信息、标题前缀或解释性废话

【双层级表达（重要）】用 HTML span 区分主干与展开，前端会渲染为不同视觉层级：
- 关键点（定义、结论、必记要点）用 <span class="kp">关键点</span> 包裹——渲染为深色加粗
- 解释说明（展开、举例、为什么）用 <span class="exp">解释文字</span> 包裹——渲染为浅灰色
- 这样读者能一眼分清"主干"与"细节"

【易错点】若该知识点存在常见误区，在末尾用一行标记：<p class="pitfall">易错：……</p>

【挖空标记（自测用）】把核心术语、定义关键词、公式关键部分用 ==……== 包裹（每段 3-8 处），供自测模式挖空；需要提示时写成 ==答案|提示==。例如：操作系统的四大特征 ==并发==、==共享==、==虚拟==、==异步性==。

【LaTeX 转义（重要）】
- 命令反斜杠只写一个：正确写法 \\lim、\\frac、\\varepsilon、\\to；错误写法 \\\\lim（两个反斜杠）
- 因为输出是纯 Markdown 文本（非 JSON 字符串），无需为反斜杠二次转义
`

export interface ExplainContext {
  title: string
  currentContent?: string
  parentTitle?: string
  childTitles?: string[]
  /** 讲解骨架提示（示例，AI 可自由调整）。由 explain-templates.renderTemplateHint 生成。 */
  templateHint?: string
}

/**
 * 清洗讲解文本中的 LaTeX 转义：
 * 部分模型会把命令反斜杠写成双反斜杠（如 \\lim），导致 KaTeX 渲染失败。
 * 仅把「2 个及以上反斜杠 + 字母」收敛为单反斜杠，避免误伤 Markdown 硬换行（行尾两空格）。
 */
export function normalizeLatex(text: string): string {
  return text.replace(/\\{2,}(?=[a-zA-Z])/g, '\\')
}

export function buildExplainUserPrompt(ctx: ExplainContext): string {
  const parts = [`知识点名称：${ctx.title}`]
  if (ctx.parentTitle) parts.push(`所属主题：${ctx.parentTitle}`)
  if (ctx.childTitles?.length) parts.push(`包含子知识点：${ctx.childTitles.join('、')}`)
  if (ctx.currentContent?.trim()) parts.push(`已有草稿（可参考补全，但需输出完整讲解）：\n${ctx.currentContent}`)
  const head = `请为以下知识点撰写完整讲解：\n\n${parts.join('\n')}`
  return ctx.templateHint ? `${head}\n\n${ctx.templateHint}` : head
}
