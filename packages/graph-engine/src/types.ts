// 图谱引擎核心类型（框架无关，不依赖 DOM/WebGL）

export interface GraphNode {
  id: string
  title: string
  x: number
  y: number
  /** 父节点 ID（包含层级） */
  parentId: string | null
  /** 聚合掌握度 0-100（决定颜色） */
  mastery: number
  /** 难度 */
  difficulty: number
  /** 知识形态 */
  type: string
  /** 节点种类：knowledge=实体知识点（默认）；tag=标签虚拟节点（跨分支概念） */
  kind?: 'knowledge' | 'tag'
}

export type RelationKind = 'prerequisite' | 'related' | 'confusable' | 'dual'
export type EdgeKind = RelationKind | 'tagged' | 'parent'

export interface GraphEdge {
  sourceId: string
  targetId: string
  relationType: EdgeKind
}

export interface GraphData {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** 视口（世界坐标）：相机中心 + 缩放 */
export interface Viewport {
  cx: number
  cy: number
  zoom: number
}

/** 屏幕尺寸 */
export interface Size {
  width: number
  height: number
}

/** LOD 层级 */
export type LodLevel = 'overview' | 'domain' | 'detail'

/** 渲染单元：要么是单个真实节点，要么是一个聚合簇 */
export interface RenderUnit {
  kind: 'node' | 'cluster'
  /** node: 节点 ID；cluster: 合成 ID */
  id: string
  x: number
  y: number
  /** cluster 的成员节点 ID 列表；node 为空数组 */
  memberIds: string[]
  /** node 的掌握度；cluster 为成员均值 */
  mastery: number
  /** node 的标题；cluster 为成员数描述 */
  label: string
}
