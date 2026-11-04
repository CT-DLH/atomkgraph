// Fastify 应用工厂：便于测试注入（app.inject），与启动入口分离

import { join, dirname } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { openDatabase, closeDatabase, type DB } from '@atomkgraph/core'
import { registerRoutes } from './routes.js'
import { registerAssets } from './assets.js'

export interface CreateAppOptions {
  dbPath: string
  logger?: boolean
  /** 图片存储目录（默认 dbPath 同级的 assets/）。 */
  assetsDir?: string
}

export interface AppHandle {
  app: FastifyInstance
  db: DB
  close: () => Promise<void>
}

/** 创建并装配 Fastify 应用（含数据库）。 */
export function createApp(opts: CreateAppOptions): AppHandle {
  const app = Fastify({ logger: opts.logger ?? false })
  const db = openDatabase(opts.dbPath)
  const assetsDir = opts.assetsDir ?? join(dirname(opts.dbPath), 'assets')
  registerRoutes(app, db, { assetsDir })
  registerAssets(app, { assetsDir })
  return {
    app,
    db,
    close: async () => {
      await app.close()
      closeDatabase()
    },
  }
}
