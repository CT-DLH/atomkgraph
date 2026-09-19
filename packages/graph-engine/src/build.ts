// 数据装配：把知识库实体 + 关联 + 掌握度装配成 GraphData（框架无关）。

import type { Knowledge, Relation } from '@atomkgraph/shared'
import type { GraphData, GraphNode, GraphEdge } from './types.js'

/**
 * 装配图谱数据。
 * @param knowledge 知识点列表
 * @param relations 关联列表
 * @param masteryOf 取某知识点聚合掌握度的函数（返回 0-100）
 */
export function buildGraphData(
  knowledge: Knowledge[],
  relations: Relation[],
  masteryOf: (id: string) => number,
): GraphData {
  const nodes: GraphNode[] = knowledge.map((k) => ({
    id: k.knowledge_id,
    title: k.title,
    x: k.pos_x,
    y: k.pos_y,
    parentId: k.parent_id,
    mastery: masteryOf(k.knowledge_id),
    difficulty: k.difficulty,
    type: k.knowledge_type,
  }))
  const ids = new Set(nodes.map((n) => n.id))
  const edges: GraphEdge[] = relations
    .filter((r) => ids.has(r.source_id) && ids.has(r.target_id))
    .map((r) => ({
      sourceId: r.source_id,
      targetId: r.target_id,
      relationType: r.relation_type,
    }))
  return { nodes, edges }
}

/** 统计概要（供仪表盘/调试）。 */
export function graphStats(data: GraphData): {
  nodes: number
  edges: number
  mastered: number
  weak: number
} {
  let mastered = 0
  let weak = 0
  for (const n of data.nodes) {
    if (n.mastery >= 80) mastered++
    else if (n.mastery < 40) weak++
  }
  return { nodes: data.nodes.length, edges: data.edges.length, mastered, weak }
}
