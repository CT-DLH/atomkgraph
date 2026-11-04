// 侧边对话 Agent 与 MCP 共用的工具契约（纯类型，不碰 HTTP / 文件系统）。
//
// 为什么放在 shared：MCP（apps/mcp）与侧边对话（packages/core 的 ChatService）
// 必须暴露**同一套**工具——同名、同参、同语义。此前两边各写一份，
// 结果 chat 侧的可视化字段整段缺失（模型连参数都看不到），且没有任何机制会报错。
// 现在两边都从 createCatalog() 取工具，定义只有一处，漂移在结构上不可能发生。

/** 一个可被调用的工具：名称 + 描述 + JSON Schema + 处理器。 */
export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** true = 会写库（侧边对话前端据此在工具卡上标注「写操作」；MCP 不用）。 */
  write?: boolean
  handler: (args: Record<string, unknown>) => Promise<unknown>
}