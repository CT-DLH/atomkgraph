// 手机端 demo 的同源托管（浏览器打开即可用，无需微信开发者工具）。
//
// 为什么由 server 托管而不是单独起 dev server：
//   - 同源 → 零 CORS 配置，也不需要 vite/webpack 一套构建
//   - demo 加载的 markdown.js 直接指向 apps/miniprogram/utils/markdown.js，
//     两端共用同一份解析器，改一处两边同时生效，不会漂
//
// 路由前缀用 /demo 而不是 /，避免和 apps/web 的单端口托管抢根路径。
// 与 web.ts / assets.ts 一样必须 `decorateReply: false`，
// 否则多个 @fastify/static 注册时 reply.sendFile 重复装饰会报错。

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'

/** 本文件 apps/server/src/demo.ts → ../../demo（apps/demo）。 */
export const DEFAULT_DEMO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'demo')

/** 小程序里那份 Markdown 解析器（demo 复用的就是它）。 */
export const MINIPROGRAM_MARKDOWN = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'miniprogram',
  'utils',
  'markdown.js',
)

export interface DemoOptions {
  /** demo 静态目录（apps/demo）。 */
  demoDir?: string
  /** 小程序 markdown.js 的绝对路径。 */
  markdownPath?: string
}

/**
 * 注册 /demo/* 静态托管 + 共用的 markdown.js。
 *
 * 目录不存在时**静默跳过**（不 throw）：demo 是可选附件，
 * 不该因为目录缺失就让整个 API 服务起不来。
 */
export function registerDemo(app: FastifyInstance, opts: DemoOptions = {}): void {
  const demoDir = opts.demoDir ?? DEFAULT_DEMO_DIR
  if (!existsSync(join(demoDir, 'index.html'))) return

  app.register(fastifyStatic, {
    root: demoDir,
    prefix: '/demo/',
    decorateReply: false,
    setHeaders(reply, filePath) {
      // 无构建、无 hash：开发期必须每次回源，否则改了页面刷新看不到
      const p = filePath.replace(/\\/g, '/')
      if (p.endsWith('.js') || p.endsWith('.css') || p.endsWith('.html')) {
        reply.header('cache-control', 'no-cache')
      }
    },
  })

  // 小程序那份 markdown.js 单独挂一条显式路由，而不是再注册一个 @fastify/static：
  // 两个静态插件都以 /demo 为前缀时，root 里找不到 miniprogram/markdown.js
  // 会先 404，轮不到第二个插件接管（find-my-way 只匹配一次）。
  //
  // 每次请求都读盘（而不是启动时读进内存）：这个文件是「两端共用」的关键，
  // 改完若还要重启后端才生效，很容易出现「demo 看着是新的、小程序其实没变」
  // 或者反过来的分叉，而这种分叉极难排查。文件只有十几 KB，读盘成本可忽略。
  const mdPath = opts.markdownPath ?? MINIPROGRAM_MARKDOWN
  if (existsSync(mdPath)) {
    app.get('/demo/miniprogram/markdown.js', async (_req, reply) => {
      return reply
        .header('content-type', 'application/javascript; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(readFileSync(mdPath, 'utf8'))
    })
  }

  // KaTeX 静态资源（katex.min.js / katex.min.css / fonts/*），供 demo 在浏览器端排版公式。
  //
  // 为什么用**显式路由**而不是再注册一个 @fastify/static：
  // 已有一个 /demo/ 前缀的静态插件，再加 /demo/katex/ 时，第一个插件会先尝试
  // 在 demoDir 里找 katex/katex.min.js → 找不到就 404，轮不到第二个插件接管
  // （find-my-way 对同一路径只匹配一次）。实测症状是返回 SPA 的 index.html。
  //
  // 所以这里用通配路由手动回文件：文件集固定（js/css/fonts），
  // 做一层路径白名单校验即可，避免路径穿越。
  const katexDist = katexDistDir()
  if (katexDist && existsSync(join(katexDist, 'katex.min.js'))) {
    app.get('/demo/katex/*', async (req, reply) => {
      const rel = String((req.params as Record<string, string>)['*'] ?? '')
      // 只允许字母/数字/下划线/连字符/点/斜杠，且不能有 ..（防路径穿越）
      if (!/^[\w\-./]+$/.test(rel) || rel.includes('..')) {
        return reply.code(400).send({ error: '非法路径' })
      }
      const abs = join(katexDist, rel)
      // 解析后必须仍在 katex dist 目录内（双保险）
      if (!abs.startsWith(katexDist) || !existsSync(abs)) {
        return reply.code(404).send({ error: 'Not Found' })
      }
      const ext = rel.slice(rel.lastIndexOf('.')).toLowerCase()
      const MIME: Record<string, string> = {
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.woff2': 'font/woff2',
        '.woff': 'font/woff',
        '.ttf': 'font/ttf',
        '.eot': 'application/vnd.ms-fontobject',
        '.svg': 'image/svg+xml',
      }
      return reply
        .type(MIME[ext] ?? 'application/octet-stream')
        // 第三方库版本随依赖锁定，可长缓存
        .header('cache-control', 'public, max-age=31536000, immutable')
        .send(readFileSync(abs))
    })
  }
}

/**
 * 解析 katex 包内 dist 目录（含 katex.min.js / katex.min.css / fonts）。
 *
 * 注意：不能直接 `require.resolve('katex')` —— server 包自己没声明 katex 依赖，
 * pnpm 的严格 node_modules 结构下解析不到（实测 `Cannot find module 'katex'`）。
 * katex 是 **packages/core** 的依赖，所以从 core 的入口位置开始解析。
 */
function katexDistDir(): string | null {
  const candidates: string[] = []
  try {
    const require_ = createRequire(import.meta.url)
    // 先按 core 的入口建 require：katex 在 core 的可见依赖里
    const coreEntry = require_.resolve('@atomkgraph/core')
    candidates.push(createRequire(coreEntry).resolve('katex'))
  } catch {
    /* 下面还有兜底 */
  }
  // 兜底：monorepo 里 pnpm 的实体目录（.pnpm/katex@x.y.z/node_modules/katex）
  for (const c of candidates) {
    const dist = dirname(c)
    if (existsSync(join(dist, 'katex.min.js'))) return dist
  }
  return null
}
