// 通用工具：ID 生成、内容哈希、时间戳

import { createHash, randomUUID } from 'node:crypto'

/** 生成带前缀的唯一 ID，便于从主键直接识别实体类型。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

/** 内容指纹：用于导入去重与防 AI 重复生成（计划书 5.1 content_hash）。 */
export function contentHash(text: string): string {
  // 空白归一化：避免因换行/多余空格导致同一内容产生不同指纹（导入去重更可靠）
  const normalized = text.trim().replace(/\s+/g, ' ')
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}

/** 统一 ISO 时间戳，便于排序与跨端解析。 */
export function nowIso(): string {
  return new Date().toISOString()
}

/** SQLite 无布尔类型，统一用 0/1 存取。 */
export function toBool(v: unknown): boolean {
  return v === 1 || v === true
}

export function fromBool(v: boolean | undefined): number {
  return v ? 1 : 0
}

/** JSON 列的安全解析（存储为 TEXT）。 */
export function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}
