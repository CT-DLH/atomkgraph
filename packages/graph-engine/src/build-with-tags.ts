// 标签虚拟节点合成（跨分支概念）：
// 把标签当作图谱中的「虚拟节点」，连接分属不同子树、共享同一抽象的知识点。
// 例：#中值定理 同时连到「微分中值定理」与「积分中值定理」。
// 数据层零改动——虚拟节点从 tag + knowledge.tag_ids 渲染时合成。

import type { Knowledge, Tag } from '@atomkgraph/shared'
import type { GraphData, GraphNode, GraphEdge } from './types.js'

export interface BuildWithTagsOptions {
  /** 是否包含标签树层级边（tag → 子 tag）。默认 false。 */
  includeTagHierarchy?: boolean
  /** 是否保留无成员的空标签节点。默认 false。 */
  includeEmptyTags?: boolean
}

/**
 * 在已有 GraphData 基础上叠加标签虚拟节点。
 *
 * - 每个 tag 合成一个虚拟节点（id 前缀 `tag:`，kind='tag'）
 * - 标签节点坐标 = 其成员知识点坐标的质心（无成员时为 0,0）
 * - 标签节点掌握度 = 成员知识点掌握度的加权均值（无成员时为 0）
 * - 新增 tagged 边：tag → knowledge
 * - 可选新增 parent 边：tag → 子 tag（标签树层级）
 *
 * @param base 现有图谱数据（含知识点节点与 relation 边）
 * @param knowledge 知识点列表（读 tag_ids）
 * @param tags 标签列表
 */
export function buildGraphWithTags(
  base: GraphData,
  knowledge: Knowledge[],
  tags: Tag[],
  opts: BuildWithTagsOptions = {},
): GraphData {
  const tagPrefix = 'tag:'
  const nodeById = new Map(base.nodes.map((n) => [n.id, n]))
  const tagById = new Map(tags.map((t) => [t.tag_id, t]))

  // 1) 收集每个标签的成员知识点 id（去重、仅保留已存在的节点）
  const members = new Map<string, string[]>()
  for (const k of knowledge) {
    for (const tid of k.tag_ids ?? []) {
      if (!tagById.has(tid)) continue
      if (!nodeById.has(k.knowledge_id)) continue
      const arr = members.get(tid)
      if (arr) arr.push(k.knowledge_id)
      else members.set(tid, [k.knowledge_id])
    }
  }

  const extraNodes: GraphNode[] = []
  const extraEdges: GraphEdge[] = []

  for (const tag of tags) {
    const memberIds = members.get(tag.tag_id) ?? []
    if (memberIds.length === 0 && !opts.includeEmptyTags) continue

    // 质心坐标 + 加权掌握度
    let sx = 0
    let sy = 0
    let mSum = 0
    let wSum = 0
    for (const id of memberIds) {
      const n = nodeById.get(id)
      if (!n) continue
      sx += n.x
      sy += n.y
      const w = 1 // 知识点权重默认 1；如需精确可传入 weight 映射
      mSum += n.mastery * w
      wSum += w
    }
    const count = memberIds.length || 1
    extraNodes.push({
      id: tagPrefix + tag.tag_id,
      title: tag.name,
      x: memberIds.length > 0 ? sx / count : 0,
      y: memberIds.length > 0 ? sy / count : 0,
      parentId: tag.parent_tag_id ? tagPrefix + tag.parent_tag_id : null,
      mastery: wSum > 0 ? mSum / wSum : 0,
      difficulty: 0,
      type: 'tag',
      kind: 'tag',
    })

    // tagged 边：标签 → 成员知识点
    for (const kid of memberIds) {
      extraEdges.push({ sourceId: tagPrefix + tag.tag_id, targetId: kid, relationType: 'tagged' })
    }

    // 标签树层级边：tag → 子 tag
    if (opts.includeTagHierarchy && tag.parent_tag_id && tagById.has(tag.parent_tag_id)) {
      extraEdges.push({
        sourceId: tagPrefix + tag.parent_tag_id,
        targetId: tagPrefix + tag.tag_id,
        relationType: 'parent',
      })
    }
  }

  return {
    nodes: [...base.nodes, ...extraNodes],
    edges: [...base.edges, ...extraEdges],
  }
}
