// IngestService 编排层单测：不依赖 LLM、PDF 与真实库，只验证「编排本身」。
//
// 重点不是「能跑通」，而是三条容易被直觉写错的规则：
//   1. prepare() 只读——不改库；dryRun 走的就是 prepare，不存在另一套演练代码
//   2. 事件按顺序抛出，入口层只订阅、不参与编排
//   3. sourceHash 三分支口径稳定——同材料导两次必须拿到同一个 hash（否则会建两张卷）

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { IngestService, summarize, type IngestEvent } from '../../packages/core/src/services/ingest-service.js'
import type { UnifiedPlan } from '../../packages/core/src/ingest/unified.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) {
    passed++
    return
  }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`,
  )
}

/** 造一个最小的 UnifiedPlan，只填 service 会读到的字段。 */
function fakePlan(title: string): UnifiedPlan {
  return {
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    source: title,
    graph_fingerprint: 'fp',
    scope: null,
    doc: { title, file_path: '', content_hash: 'doc-hash', pages: [] } as never,
    chapters: [],
    counts: { content: 1, exercise: 1, answer: 1, summary: 0 },
    stats: {
      knowledge_sections: 1,
      knowledge_nodes: 2,
      questions: 3,
      answers_missing: 0,
      needs_review: 0,
      cached_sections: 0,
      cached_guides: 0,
      aligned: 0,
      semantic_matched: 0,
    },
    knowledge: {
      items: [
        {
          action: 'create',
          path: '第6章/应用层',
          new_chars: 100,
          old_chars: 0,
          reason: '测试',
          node: {
            title: '应用层',
            content: '测试正文',
            parent_hint: null,
            knowledge_type: 'overview',
          },
        },
      ],
      counts: { create: 1, update: 0, unchanged: 0, conflict: 0 },
      cross_level: 0,
    },
    questions: [],
    sheets: [],
    warnings: [],
    failed_sections: [],
    graph_context: null,
  } as unknown as UnifiedPlan
}

const db = openDatabase(':memory:')
try {
  const events: IngestEvent[] = []
  const svc = new IngestService({
    db,
    onEvent: (e) => events.push(e),
  })

  // ── 1. from-plan 路径：prepare 只读，不调模型 ────────────────────────────
  {
    const plan = fakePlan('第六章 应用层')
    const before = (db.prepare('SELECT COUNT(*) AS n FROM knowledge').get() as { n: number }).n
    const r = await svc.prepare({ source: { kind: 'plan', plan }, parentId: 'root' })
    const after = (db.prepare('SELECT COUNT(*) AS n FROM knowledge').get() as { n: number }).n
    eq('prepare 不写库', after, before)
    eq('原样返回计划对象', r.plan, plan)
    eq('plan 路径给出计划 hash 作为 sourceHash', r.sourceHash?.length, 64)
    assert(events.some((e) => e.phase === 'load' && e.message.includes('外部计划')), 'load 事件')
  }

  // ── 2. 同一份计划的 sourceHash 稳定 ─────────────────────────────────────
  {
    const plan = fakePlan('第六章 应用层')
    const a = await svc.prepare({ source: { kind: 'plan', plan }, parentId: 'root' })
    const b = await svc.prepare({ source: { kind: 'plan', plan }, parentId: 'root' })
    eq('同材料两次 prepare 的 sourceHash 相同', a.sourceHash, b.sourceHash)
  }

  // ── 3. run(dryRun) 只 prepare，不 commit ─────────────────────────────────
  {
    const plan = fakePlan('第六章 应用层')
    const before = (db.prepare('SELECT COUNT(*) AS n FROM knowledge').get() as { n: number }).n
    const r = await svc.run({ source: { kind: 'plan', plan }, parentId: 'root', dryRun: true })
    const after = (db.prepare('SELECT COUNT(*) AS n FROM knowledge').get() as { n: number }).n
    eq('dryRun 有 prepared', Boolean(r.prepared), true)
    eq('dryRun 无 result', r.result, null)
    eq('dryRun 不写库', after, before)
  }

  // ── 4. 摘要保留关键决策信息 ──────────────────────────────────────────────
  {
    const plan = fakePlan('第六章 应用层')
    const p = await svc.prepare({ source: { kind: 'plan', plan }, parentId: 'root' })
    const lines = summarize(p)
    assert(lines.some((l) => l.includes('知识点')), '摘要要有知识点行')
    assert(lines.some((l) => l.includes('新建')), '摘要要有新建/更新计数')
  }

  // ── 5. 缓存未命中且无文件 → 明确报错，不静默造空文档 ────────────────────
  {
    let err = ''
    try {
      await svc.prepare({ source: { kind: 'token', token: 'f'.repeat(64) }, parentId: 'root' })
    } catch (e) {
      err = (e as Error).message
    }
    assert(err.includes('没有文件路径'), `缓存未命中必须报错（实际：${err || '没报错'}）`)
  }

  // ── 6. 事件是唯一的进度出口 ─────────────────────────────────────────────
  {
    assert(events.length > 0, '事件回调被触发')
    assert(
      events.every((e) => ['load', 'vision', 'plan', 'apply', 'link'].includes(e.phase)),
      'phase 取值受控',
    )
    assert(
      events.every((e) => ['info', 'warn'].includes(e.level)),
      'level 取值受控',
    )
  }
} finally {
  closeDatabase()
}

console.log(`✓ ingest-service ${passed} 项断言全过`)
