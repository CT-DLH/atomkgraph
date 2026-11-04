// 侧边对话 Agent（R50）：会话与消息持久化。
// 架构同其他 repo：只做 SQLite 存取，不含 LLM / 工具编排（见 services/chat-service.ts）。

import type { DB } from '../db/connection.js'
import { newId, nowIso } from '../db/util.js'
import type { ToolCall } from '../llm/client.js'

/** 对话会话。anchor_id 可选地把会话锚定到一个知识点，供上下文裁剪。 */
export interface ChatSession {
  session_id: string
  title: string
  anchor_id: string | null
  create_time: string
  update_time: string
}

/** 消息角色：用户 / 助手 / 工具结果。 */
export type ChatRole = 'user' | 'assistant' | 'tool'

/**
 * 一条对话消息。
 * - assistant 行 `tool_calls` 存本轮发起的工具调用（可空数组）
 * - tool 行用 `tool_call_id` 指回对应的调用，`tool_name` 便于展示
 * - `meta` 存非结构化附加信息（如 token 用量、耗时）
 */
export interface ChatMessageRecord {
  message_id: string
  session_id: string
  role: ChatRole
  content: string
  tool_calls: ToolCall[]
  tool_call_id: string | null
  tool_name: string | null
  meta: Record<string, unknown>
  create_time: string
}

interface SessionRow {
  session_id: string
  title: string
  anchor_id: string | null
  create_time: string
  update_time: string
}

interface MessageRow {
  message_id: string
  session_id: string
  role: string
  content: string
  tool_calls: string
  tool_call_id: string | null
  tool_name: string | null
  meta: string
  create_time: string
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToSession(r: SessionRow): ChatSession {
  return {
    session_id: r.session_id,
    title: r.title,
    anchor_id: r.anchor_id,
    create_time: r.create_time,
    update_time: r.update_time,
  }
}

function rowToMessage(r: MessageRow): ChatMessageRecord {
  return {
    message_id: r.message_id,
    session_id: r.session_id,
    role: (['user', 'assistant', 'tool'].includes(r.role) ? r.role : 'user') as ChatRole,
    content: r.content,
    tool_calls: parseJson<ToolCall[]>(r.tool_calls, []),
    tool_call_id: r.tool_call_id,
    tool_name: r.tool_name,
    meta: parseJson<Record<string, unknown>>(r.meta, {}),
    create_time: r.create_time,
  }
}

export interface CreateChatSessionInput {
  title?: string
  anchor_id?: string | null
}

export interface AddChatMessageInput {
  role: ChatRole
  content?: string
  tool_calls?: ToolCall[]
  tool_call_id?: string | null
  tool_name?: string | null
  meta?: Record<string, unknown>
}

export class ChatRepository {
  constructor(private db: DB) {}

  // ---- 会话 ----

  createSession(input: CreateChatSessionInput = {}): ChatSession {
    const now = nowIso()
    const entity: ChatSession = {
      session_id: newId('chat'),
      title: input.title?.trim() || '新对话',
      anchor_id: input.anchor_id ?? null,
      create_time: now,
      update_time: now,
    }
    this.db
      .prepare(
        `INSERT INTO chat_session (session_id, title, anchor_id, create_time, update_time)
         VALUES (@session_id, @title, @anchor_id, @create_time, @update_time)`,
      )
      .run(entity)
    return entity
  }

  findSession(id: string): ChatSession | null {
    const row = this.db.prepare('SELECT * FROM chat_session WHERE session_id = ?').get(id) as
      | SessionRow
      | undefined
    return row ? rowToSession(row) : null
  }

  listSessions(limit = 50): ChatSession[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_session ORDER BY update_time DESC, rowid DESC LIMIT ?')
      .all(limit) as SessionRow[]
    return rows.map(rowToSession)
  }

  updateSession(
    id: string,
    patch: { title?: string; anchor_id?: string | null },
  ): ChatSession | null {
    const cur = this.findSession(id)
    if (!cur) return null
    this.db
      .prepare(
        `UPDATE chat_session SET title = @title, anchor_id = @anchor_id, update_time = @update_time
         WHERE session_id = @session_id`,
      )
      .run({
        session_id: id,
        title: patch.title !== undefined ? patch.title : cur.title,
        anchor_id: patch.anchor_id !== undefined ? patch.anchor_id : cur.anchor_id,
        update_time: nowIso(),
      })
    return this.findSession(id)
  }

  /** 触碰会话更新时间（发消息后调用，让列表按最近活跃排序）。 */
  touchSession(id: string): void {
    this.db
      .prepare('UPDATE chat_session SET update_time = ? WHERE session_id = ?')
      .run(nowIso(), id)
  }

  deleteSession(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM chat_message WHERE session_id = ?').run(id)
      return this.db.prepare('DELETE FROM chat_session WHERE session_id = ?').run(id).changes
    })
    return tx() > 0
  }

  // ---- 消息 ----

  addMessage(sessionId: string, input: AddChatMessageInput): ChatMessageRecord {
    const entity: ChatMessageRecord = {
      message_id: newId('msg'),
      session_id: sessionId,
      role: input.role,
      content: input.content ?? '',
      tool_calls: input.tool_calls ?? [],
      tool_call_id: input.tool_call_id ?? null,
      tool_name: input.tool_name ?? null,
      meta: input.meta ?? {},
      create_time: nowIso(),
    }
    this.db
      .prepare(
        `INSERT INTO chat_message
           (message_id, session_id, role, content, tool_calls, tool_call_id, tool_name, meta, create_time)
         VALUES
           (@message_id, @session_id, @role, @content, @tool_calls, @tool_call_id, @tool_name, @meta, @create_time)`,
      )
      .run({
        ...entity,
        tool_calls: JSON.stringify(entity.tool_calls),
        meta: JSON.stringify(entity.meta),
      })
    this.touchSession(sessionId)
    return entity
  }

  listMessages(sessionId: string): ChatMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_message WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as MessageRow[]
    return rows.map(rowToMessage)
  }

  countMessages(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM chat_message WHERE session_id = ?')
      .get(sessionId) as { n: number }
    return row.n
  }
}
