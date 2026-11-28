// AtomKGraph MCP Server
// 架构约定：不直连数据库，全部经 HTTP API 调 server（薄客户端）。
// 使用 MCP SDK 低层 Server API（跨版本最稳）。
//
// 工具定义（64 个原始工具 + 12 个 action 派发工具）已统一收进 @atomkgraph/shared/agent，
// 侧边对话用的是同一份目录——同名、同参、同语义，改一处两边一起变。

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { ApiError, createToolCatalog, type ToolDef } from '@atomkgraph/shared/agent'
import { api } from './client.js'

const catalog = createToolCatalog(api)

/** 原始粒度工具（64 个）：保留导出供规格自检脚本使用，不再直接注册。 */
export const LEGACY_TOOLS: ToolDef[] = catalog.legacy
/** 对外工具清单（12 个）：按资源域合并，动作放进 action 字段。 */
export const TOOLS: ToolDef[] = catalog.tools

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

