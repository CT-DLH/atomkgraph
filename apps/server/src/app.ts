// Fastify 应用工厂：便于测试注入（app.inject），与启动入口分离

import { join, dirname } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { openDatabase, closeDatabase, type DB } from '@atomkgraph/core'
import { registerRoutes, type RoutesHandle } from './routes.js'
import { registerAssets } from './assets.js'
import { registerWeb } from './web.js'
import { registerDemo } from './demo.js'

export interface CreateAppOptions {
  dbPath: string
  logger?: boolean
  /** 图片存储目录（默认 dbPath 同级的 assets/）。 */
  assetsDir?: string
  /**
   * Web 构建产物目录（apps/web/dist）。给了就用同一端口托管前端页面，
   * 不给则只开 API（开发期用 Vite 5173，生产用单端口 3939）。
   */
  webDist?: string
}

export interface AppHandle {
  app: FastifyInstance
  db: DB
  /** 路由内部暴露的检索服务/后端身份，供启动后做向量索引自愈。 */
  routes: RoutesHandle
  close: () => Promise<void>
}

/** 创建并装配 Fastify 应用（含数据库）。 */
export function createApp(opts: CreateAppOptions): AppHandle {
  const app = Fastify({ logger: opts.logger ?? false })
  const db = openDatabase(opts.dbPath)
  const assetsDir = opts.assetsDir ?? join(dirname(opts.dbPath), 'assets')
  const routes = registerRoutes(app, db, { assetsDir })
  registerAssets(app, { assetsDir })
  // 手机端 demo（/demo）：同源托管，零 CORS。目录不存在时内部会静默跳过。
  // 必须在 registerWeb 之前注册：web.ts 的 setNotFoundHandler 会兜底所有 GET，
  // 但 /demo/* 是精确注册的静态路由，find-my-way 里静态优先于通配符，顺序其实不影响；
  // 这里放在前面只是让「demo 可用」先于「SPA 兜底」被建立。
  registerDemo(app)
  // 单端口部署：接口与页面同源，前端 /api/* 相对路径无需任何代理配置。
  if (opts.webDist) registerWeb(app, { distDir: opts.webDist })
  return {
    app,
    db,
    routes,
    close: async () => {
      await app.close()
      closeDatabase()
    },
  }
}
