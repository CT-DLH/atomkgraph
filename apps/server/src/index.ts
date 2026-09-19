// AtomKGraph HTTP 服务入口（架构约定：SQLite 只有 server 这一个写入进程）
// 启动：pnpm --filter @atomkgraph/server dev

import { join } from 'node:path'
import { createApp } from './app.js'

const PORT = Number(process.env.PORT ?? 3939)
const HOST = process.env.HOST ?? '127.0.0.1'
const DB_PATH = process.env.AKG_DB_PATH ?? join(process.cwd(), 'data', 'atomkgraph.db')

const { app, close } = createApp({ dbPath: DB_PATH, logger: true })

// 优雅关闭：确保 WAL 落盘、连接释放
const shutdown = async (): Promise<void> => {
  try {
    await close()
  } finally {
    process.exit(0)
  }
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

app
  .listen({ port: PORT, host: HOST })
  .then((addr) => {
    app.log.info(`AtomKGraph server 已启动: ${addr}`)
    app.log.info(`数据库: ${DB_PATH}`)
  })
  .catch((err) => {
    app.log.error(err)
    process.exit(1)
  })
