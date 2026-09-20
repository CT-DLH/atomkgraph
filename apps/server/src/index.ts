// AtomKGraph HTTP 服务入口（架构约定：SQLite 只有 server 这一个写入进程）
// 启动：pnpm --filter @atomkgraph/server dev

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'

const PORT = Number(process.env.PORT ?? 3939)
const HOST = process.env.HOST ?? '127.0.0.1'
// 数据库路径基于「文件位置」而非 process.cwd()：
// 避免从不同目录启动时连到不同的库（曾出现根目录误连空库）。
// 本文件 src/index.ts 或 dist/index.js → 上一级即包根 apps/server → data/atomkgraph.db
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DB_PATH = process.env.AKG_DB_PATH ?? join(PKG_ROOT, 'data', 'atomkgraph.db')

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
