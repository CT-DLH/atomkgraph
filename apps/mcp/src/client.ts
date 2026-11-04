// MCP 侧的 HTTP 传输：只是把 shared 的 API 方法接到本机 server（默认 127.0.0.1:3939）。
// 方法定义、工具定义都在 @atomkgraph/shared/agent——这里只剩「怎么把请求发出去」。

import { createApi } from '@atomkgraph/shared/agent'

const BASE = process.env.AKG_API_BASE ?? 'http://127.0.0.1:3939'

export const api = createApi(async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      // 非 JSON 响应（反代错误页等）原样带出去，让 ApiError 的消息里能看到原文。
      parsed = { error: text.slice(0, 500) }
    }
  }
  return { status: res.status, body: parsed }
})

export { ApiError } from '@atomkgraph/shared/agent'
export type { Api, OutlineNode, KnowledgeOutline, KnowledgeBrief } from '@atomkgraph/shared/agent'

