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

import { readFileSync, existsSync, statSync } from 'node:fs'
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
 * 版本指纹 = index.html 里引用的 assets 文件名，排序后拼接。
 *
 * 必须与前端 `apps/web/src/lib/version-check.ts` 的 `versionFromRefs()`
 * 用**完全相同的规则**，否则每次打开都会误判为新版本、白刷一次。
 *
 * 为什么从 index.html 里抠而不是扫 assets 目录：index.html 才是「用户实际
 * 拿到的那份入口」，它引用的文件名就是这一版的真实身份。扫目录会把上一版
 * 遗留的孤儿文件也算进来，且目录顺序不稳定。
 */
function versionFromHtml(indexHtml: string): string {
  const hits = indexHtml.match(/\/assets\/[^"'?#]+\.(?:js|css)/g)
  if (hits && hits.length > 0) return hits.sort().join('|')
  return ''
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

  /**
   * 读 index.html，并按 mtime 缓存。
   *
   * 为什么不能只在启动时读一次（这是踩过的坑）：
   * 重新 `pnpm build:web` 后不重启后端，会话里那份旧的 indexHtml 还在内存中，
   * 而静态文件走的却是磁盘上的**新**文件 —— 于是 `/` 返回旧 HTML（引用已删除的
   * assets，白屏），`/api/version` 报旧版本号。实测就是这样发现指纹对不上的。
   *
   * 用 mtime 做缓存键：只在文件真的变了才重读，正常请求仍然是内存读，
   * 既不影响性能，也不会出现「代码更新了但服务还抱着旧副本」。
   */
  let cachedHtml = ''
  let cachedMtime = -1
  const readIndexHtml = (): string => {
    try {
      const st = statSync(indexPath)
      if (st.mtimeMs !== cachedMtime) {
        cachedHtml = readFileSync(indexPath, 'utf8')
        cachedMtime = st.mtimeMs
      }
      return cachedHtml
    } catch {
      // 文件被删/读不了：退回上次读到的内容，尽量不白屏
      return cachedHtml
    }
  }

  /**
   * 版本探测端点（供 apps/web/src/lib/version-check.ts 调用）。
   *
   * 版本号**每次请求实时算**（见上面 readIndexHtml 的说明）。
   * 必须 **no-store**：它存在的全部意义就是「绕过缓存问当前版本」，
   * 一旦被缓存就失去了作用。
   */
  app.get('/api/version', (_req, reply) => {
    return reply
      .header('cache-control', 'no-store, must-revalidate')
      .header('pragma', 'no-cache')
      .type('application/json; charset=utf-8')
      .send({ version: versionFromHtml(readIndexHtml()) })
  })

  app.register(fastifyStatic, {
    root: opts.distDir,
    prefix: '/',
    decorateReply: false,
    setHeaders(reply, filePath) {
      const p = filePath.replace(/\\/g, '/')
      if (p.endsWith('/index.html') || p.endsWith('index.html')) {
        // index.html 允许**长缓存**，这是「断网也能打开」的唯一办法：
        //   实测 no-cache → 后端一关就 ERR_CONNECTION_REFUSED，页面打不开；
        //   长 max-age   → 后端关掉仍能从 HTTP 缓存冷启动。
        //   （见 scripts/android/probe-offline-policy.ts 的对照实验）
        //
        // 长缓存的风险是「用户被钉在旧版本」，因为 index.html 是入口、
        // URL 必须稳定、无法带 hash。两道兜底都在这儿：
        //   1. 前端启动时用 /api/version 探测（不受缓存影响），版本不同就
        //      跳 ?akgv=<新版> —— 换 URL 即换缓存键，立刻拿到新入口。
        //   2. 故意**不加 immutable**：这样用户手动刷新时浏览器仍会回源校验，
        //      万一版本探测本身出问题，按一下刷新就能自救。
        reply.header('cache-control', 'public, max-age=31536000')
      } else if (p.includes('/assets/')) {
        // 带内容 hash 的文件名：内容变则 URL 变，可以放心 immutable。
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
      // 与上面 fastifyStatic 的 index.html 保持一致：
      // SPA 兜底返回的是同一份入口，缓存策略必须相同，否则从子路径进来
      // 仍然拿不到离线能力。
      .header('cache-control', 'public, max-age=31536000')
      .type('text/html; charset=utf-8')
      .send(readIndexHtml())
  })
}
