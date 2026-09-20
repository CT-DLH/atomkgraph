// AtomKGraph HTTP 服务入口（架构约定：SQLite 只有 server 这一个写入进程）
// 启动：pnpm --filter @atomkgraph/server dev

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { createApp } from './app.js'

// 加载项目根目录的 .env（在读取任何配置之前）。Node 20.12+ 内置 loadEnvFile，零依赖。
const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT_ENV = join(__dirname, '..', '..', '..', '.env')
if (existsSync(ROOT_ENV)) {
  try {
    process.loadEnvFile(ROOT_ENV)
  } catch (e) {
    console.warn('[env] 加载 .env 失败:', (e as Error).message)
  }
}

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
