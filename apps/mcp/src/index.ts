#!/usr/bin/env node
// AtomKGraph MCP Server 入口（stdio 传输）
// 依赖后端 HTTP API 已启动（默认 http://127.0.0.1:3939，可用 AKG_API_BASE 覆盖）

import { runStdio } from './server.js'

runStdio().catch((err) => {
  console.error('[atomkgraph-mcp] 启动失败:', err)
  process.exit(1)
})
