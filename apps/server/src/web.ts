// 生产部署：由 server 单端口托管 Web 构建产物（apps/web/dist）。
//
// 为什么采用「server 托管」而不是把 dist 丢给 Nginx/对象存储：
// 前端所有请求都是**同源相对路径** `/api/*`（见 apps/web/src/api.ts），单端口托管天然同源，
// 零 CORS、零代理配置；反过来用 Nginx 还得额外写一条 /api 反代，且上传图片
// （POST /api/upload-image，multipart）与 SSE 流式对话都要逐个调转发参数。
//
// 路由优先级：find-my-way 里静态路由（/api/... 已注册的那些）优于通配符 `/*`，
// 所以静态托管不会吞掉接口；未匹配到的路径统一交给 notFoundHandler：
//   - /api/* 与 /health → JSON 404（不能让前端拿 HTML 当 JSON 解析）
//   - 其余 GET → 回 index.html（SPA 兜底；本项目无 path 路由，属保险措施）

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'

/** 默认 Web 构建目录：本文件 apps/server/src/web.ts → ../../web/dist。 */
export const DEFAULT_WEB_DIST = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')

export interface WebOptions {
  /** 已构建好的 dist 目录（必须含 index.html）。 */
  distDir: string
}

/**
 * 注册 Web 静态托管 + SPA 兜底。
 * 与 assets.ts 的图床静态托管共存：两处都必须 `decorateReply: false`，
 * 否则第二个 @fastify/static 注册时会因 reply.sendFile 重复装饰报错。
 */
export function registerWeb(app: FastifyInstance, opts: WebOptions): void {
  const indexPath = join(opts.distDir, 'index.html')
  if (!existsSync(indexPath)) {
    throw new Error(`Web 构建产物缺失：${indexPath}（请先执行 pnpm build:web）`)
  }
  // 读进内存：index.html 很小，且每次 SPA 兜底都要读，避免同步 IO 打在请求路径上。
  const indexHtml = readFileSync(indexPath, 'utf8')

  app.register(fastifyStatic, {
    root: opts.distDir,
    prefix: '/',
    decorateReply: false,
    // 带 hash 的产物（/assets/index-xxxx.js）可长缓存；index.html 必须每次回源，
    // 否则用户改完部署后浏览器仍加载旧入口、引用已删除的资源。
    setHeaders(reply, filePath) {
      const p = filePath.replace(/\\/g, '/')
      if (p.endsWith('/index.html') || p.endsWith('index.html')) {
        reply.header('cache-control', 'no-cache')
      } else if (p.includes('/assets/')) {
        reply.header('cache-control', 'public, max-age=31536000, immutable')
      }
    },
  })

  app.setNotFoundHandler((req, reply) => {
    // noUncheckedIndexedAccess：split 的首项在类型上是 string | undefined，显式兜底。
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const isApi = path === '/health' || path.startsWith('/api/') || path === '/api'
    // 接口与写请求一律真 404，避免「POST 打错路径返回 200 HTML」这种假成功。
    if (isApi || req.method !== 'GET') {
      return reply.code(404).send({ error: 'Not Found', path })
    }
    return reply
      .code(200)
      .header('cache-control', 'no-cache')
      .type('text/html; charset=utf-8')
      .send(indexHtml)
  })
}
