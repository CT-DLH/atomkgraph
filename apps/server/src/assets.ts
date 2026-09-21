// 本地图床：图片上传 + 静态托管（计划书 8B：assets/{knowledge_id}/）
// 文件系统操作放在 server 层——server 是唯一写入进程。

import { join, extname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'

/** 允许的图片扩展名（按 MIME 映射）。 */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
}

const MAX_BYTES = 10 * 1024 * 1024 // 10MB

export interface AssetsOptions {
  /** 图片存储根目录（默认 apps/server/data/assets）。 */
  assetsDir: string
}

/**
 * 注册本地图床路由：
 *   POST /api/upload-image  上传图片，返回可引用的 URL
 *   GET  /api/assets/*      静态托管（Markdown 里用 /api/assets/xxx 引用）
 */
export function registerAssets(app: FastifyInstance, opts: AssetsOptions): void {
  const assetsDir = opts.assetsDir
  mkdirSync(assetsDir, { recursive: true })

  app.register(multipart, { limits: { fileSize: MAX_BYTES } })

  // 静态托管：/api/assets/{filename}
  app.register(fastifyStatic, {
    root: assetsDir,
    prefix: '/api/assets/',
    decorateReply: false,
  })

  app.post('/api/upload-image', async (req, reply) => {
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: '缺少文件字段 file' })

    const mime = file.mimetype
    const ext = EXT_BY_MIME[mime]
    if (!ext) {
      return reply.code(415).send({ error: `不支持的图片类型：${mime}` })
    }

    const buf = await file.toBuffer()
    if (buf.length > MAX_BYTES) {
      return reply.code(413).send({ error: '文件超过 10MB 限制' })
    }

    const name = `${Date.now()}-${randomBytes(6).toString('hex')}${ext}`
    await writeFile(join(assetsDir, name), buf)

    const url = `/api/assets/${name}`
    return { ok: true, url, name, size: buf.length, mime }
  })
}

/** 从文件名安全取扩展名（备用）。 */
export function safeExt(filename: string): string {
  return extname(filename).toLowerCase()
}
