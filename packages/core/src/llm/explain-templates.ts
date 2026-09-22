// 讲解模板（模块3）：按知识类型给出的示例骨架。
// 重要：模板只是「示例」，key 供 AI 参考——AI 可自由增删段、改标题、发明自己的 key。
// required=true 的段建议必出，optional 段由 AI 判断内容是否必要。

import type { KnowledgeType } from '@atomkgraph/shared'

export interface TemplateSection {
  /** 段落标识（示例，AI 可自由选用或另起） */
  key: string
  /** 段标题（示例，AI 可改写） */
  title: string
  /** 是否建议必出 */
  required: boolean
  /** 给 AI 的写作指引 */
  hint: string
}

export interface ExplainTemplate {
  id: string
  name: string
  /** 适配的知识类型（用于自动匹配） */
  forType: KnowledgeType[]
  sections: TemplateSection[]
}

/** 内置示例模板（非穷举，AI 可自由发挥）。 */
export const TEMPLATES: ExplainTemplate[] = [
  {
    id: 'fact',
    name: '事实型',
    forType: ['fact'],
    sections: [
      { key: 'what', title: '是什么', required: true, hint: '一句话说清该事实/概念' },
      { key: 'features', title: '关键特征', required: true, hint: '最需要记住的特征' },
      { key: 'distinguish', title: '区分', required: false, hint: '与相邻/易混概念的区别' },
      { key: 'example', title: '例子', required: false, hint: '帮助理解的例子（不写成习题）' },
    ],
  },
  {
    id: 'mechanism',
    name: '机制型',
    forType: ['mechanism'],
    sections: [
      { key: 'goal', title: '机制目标', required: true, hint: '这个机制要解决什么问题' },
      { key: 'trigger', title: '触发条件', required: true, hint: '何时/由什么触发' },
      { key: 'flow', title: '执行流程', required: true, hint: '关键步骤的因果链' },
      { key: 'state', title: '状态变化', required: false, hint: '涉及的状态迁移' },
      { key: 'boundary', title: '边界条件', required: false, hint: '何时失效或需注意' },
    ],
  },
  {
    id: 'derivation',
    name: '推导型',
    forType: ['derivation'],
    sections: [
      { key: 'definition', title: '定义', required: true, hint: '这个定理/解法是什么' },
      { key: 'premise', title: '前提', required: true, hint: '成立需要哪些条件' },
      { key: 'steps', title: '推导', required: true, hint: '从前提到结论的关键步骤（可给思路，不必写死数值）' },
      { key: 'conclusion', title: '结论', required: true, hint: '最终结论' },
      { key: 'applies', title: '适用', required: false, hint: '何时能用、何时失效' },
    ],
  },
  {
    id: 'argument',
    name: '论证型',
    forType: ['argument'],
    sections: [
      { key: 'thesis', title: '论点', required: true, hint: '核心主张' },
      { key: 'evidence', title: '论据', required: true, hint: '支撑论点的主要依据' },
      { key: 'objection', title: '反面', required: false, hint: '对立观点或常见反驳' },
      { key: 'rebuttal', title: '回应', required: false, hint: '如何回应反驳' },
      { key: 'conclusion', title: '结论', required: true, hint: '收束' },
    ],
  },
  {
    id: 'overview',
    name: '综述型（父节点）',
    forType: ['fact', 'mechanism', 'derivation', 'argument', 'skill'],
    sections: [
      { key: 'topic', title: '主题', required: true, hint: '本节讲什么' },
      { key: 'children', title: '包含内容', required: true, hint: '包含哪些子主题' },
      { key: 'relation', title: '相互关系', required: false, hint: '子主题之间如何关联' },
      { key: 'path', title: '学习路径', required: false, hint: '建议的学习顺序' },
    ],
  },
]

/** 按知识类型选模板；有子节点（父节点）时优先综述型。 */
export function pickTemplate(
  type: KnowledgeType,
  hasChildren: boolean,
): ExplainTemplate {
  if (hasChildren) {
    const ov = TEMPLATES.find((t) => t.id === 'overview')
    if (ov) return ov
  }
  return TEMPLATES.find((t) => t.forType.includes(type)) ?? TEMPLATES[0]!
}

/** 把模板骨架拼成给 AI 的提示文本（强调「示例、可自由调整」）。 */
export function renderTemplateHint(tpl: ExplainTemplate): string {
  const lines = tpl.sections.map(
    (s) =>
      `  - ${s.title}（key 示例：${s.key}${s.required ? '，建议必出' : '，可选'}）：${s.hint}`,
  )
  return `【讲解骨架（示例，供参考）】以下是「${tpl.name}」类知识的常见结构：
${lines.join('\n')}
注意：这只是示例。请根据实际内容判断——可增删段落、改写标题、另起更合适的 key；不必机械照搬。必出项若内容确无对应，可省略。`
}
