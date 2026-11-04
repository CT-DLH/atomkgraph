// Agent 工具契约（DEEP 子路径导出：@atomkgraph/shared/agent）。
//
// 只有 Node 侧（apps/mcp / apps/server / packages/core）会 import 这里——
// 根入口 src/index.ts 保持浏览器安全，web 端不碰这一层。
export * from './types.js'
export * from './api.js'
export * from './catalog.js'

