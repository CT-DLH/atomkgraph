// 增量比对认领的纯逻辑测试
//
// 测「材料里本会新建的节点，经正文比对确认同义后，能否产出 force 认领决策」——
// 这是增量流水线防重复的核心：LLM 已判同义，不能被同名正主预留挡回新建。
//
// 运行：npx tsx scripts/test-reconcile-update.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { reconcileUpdates, RECONCILE_SYSTEM_PROMPT, RECONCILE_VERSION } from '../../packages/core/src/ingest/reconcile-update.js'
import type { MergeInputNode } from '../../packages/core/src/ingest/knowledge-merge.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) { passed++; return }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const db = openDatabase(':memory:') // 真实 schema（collectSubtree 会用多列）
const now = '2026-01-01 00:00:00'
const root = 'kn_root'
db.prepare('INSERT INTO knowledge (knowledge_id,title,content,parent_id,create_time,update_time) VALUES (?,?,?,?,?,?)')
  .run(root, '根', '', null, now, now)
const A = 'kn_aaa'
const B = 'kn_bbb'
db.prepare('INSERT INTO knowledge (knowledge_id,title,content,parent_id,create_time,update_time) VALUES (?,?,?,?,?,?)')
  .run(A, '字符计数法', '用计数字段表示帧长：4 字节计数值 + 数据。', root, now, now)
db.prepare('INSERT INTO knowledge (knowledge_id,title,content,parent_id,create_time,update_time) VALUES (?,?,?,?,?,?)')
  .run(B, '字节填充法', '用 ESC 转义特殊字符 SOH/EOT。', root, now, now)

// 固定的假 embedding：按标题首字给向量，保证「字符计数」节点召回到 A
const embed = async (texts: string[]) => texts.map((t) => {
  if (t.includes('字符计数') || t.includes('计数字段')) return [1, 0, 0]
  if (t.includes('字节填充') || t.includes('ESC')) return [0, 1, 0]
  return [0.33, 0.33, 0.33]
})

const nodeA: MergeInputNode = { uid: 'n1', title: '字符计数法（Character Counting Method）', content: '字符计数法在每帧开头用固定字节写计数值，再跟数据。' }
const nodeB: MergeInputNode = { uid: 'n2', title: '零比特填充', content: '发送端遇连续 5 个 1 就插 0。' }

try {
  // ── 1. prompt 内容 ────────────────────────────────────────────────
  assert(RECONCILE_SYSTEM_PROMPT.includes('不是标题像不像'), 'prompt 强调正文而非标题')
  assert(RECONCILE_SYSTEM_PROMPT.includes('拿不准就不认'), 'prompt 保守策略')

  // ── 2. 同义 → force same ──────────────────────────────────────────
  {
    const chat = async () => ({ content: JSON.stringify({ results: [
      { index: 1, same: true, target: A, reason: '都在讲计数字段定界' },
      { index: 2, same: false },
    ] }), finish_reason: 'stop' }) as any
    const r = await reconcileUpdates(db, root, [nodeA, nodeB], new Set(['n1', 'n2']), { embed, chat })
    eq('认领 1 个', r.stats.adopted, 1)
    eq('保持新建 1 个', r.rejected, 1)
    const d = r.decisions.get('n1')
    assert(Boolean(d), 'n1 有决策')
    eq('关系是 same', d!.relation, 'same')
    eq('指向 A', d!.target_ids, [A])
    eq('带 force 放行', d!.force, true)
    assert(!r.decisions.has('n2'), 'n2 不认领')
  }

  // ── 3. 只比对 create 节点（focusUids 过滤）──────────────────────────
  {
    let promptSeen = ''
    const chat = async (_cfg: any, msgs: any[]) => {
      promptSeen = msgs[1]!.content
      return { content: JSON.stringify({ results: [{ index: 1, same: false }] }), finish_reason: 'stop' } as any
    }
    const r = await reconcileUpdates(db, root, [nodeA, nodeB], new Set(['n2']), { embed, chat })
    eq('只比对 1 个（focus 过滤生效）', r.stats.compared, 1)
    assert(promptSeen.includes('零比特填充'), 'prompt 里是 n2 的内容')
    assert(!promptSeen.includes('字符计数法（Character'), 'prompt 里没有 n1 的内容')
  }

  // ── 4. target 不在候选里 → reject ──────────────────────────────────
  {
    const chat = async () => ({ content: JSON.stringify({ results: [{ index: 1, same: true, target: 'kn_not_in_pool' }] }), finish_reason: 'stop' }) as any
    const r = await reconcileUpdates(db, root, [nodeA], new Set(['n1']), { embed, chat })
    eq('伪造 target 不认领', r.stats.adopted, 0)
    eq('计入 rejected', r.rejected, 1)
  }

  // ── 5. 坏 JSON / 空正文 → 降级不认 ─────────────────────────────────
  {
    const chat = async () => ({ content: '这不是 JSON', finish_reason: 'stop' }) as any
    const r = await reconcileUpdates(db, root, [nodeA], new Set(['n1']), { embed, chat })
    eq('坏 JSON 不认领', r.stats.adopted, 0)
    assert(r.warnings.some((w) => w.includes('坏 JSON')), '记了坏 JSON warning')
  }
  {
    const chat = async () => ({ content: '', finish_reason: 'stop' }) as any
    const r = await reconcileUpdates(db, root, [nodeA], new Set(['n1']), { embed, chat })
    eq('空正文不认领', r.stats.adopted, 0)
    assert(r.warnings.some((w) => w.includes('返回空正文')), '记了空正文 warning')
  }

  // ── 6. embedding 失败 → 降级 ───────────────────────────────────────
  {
    const badEmbed = async () => { throw new Error('network down') }
    const r = await reconcileUpdates(db, root, [nodeA], new Set(['n1']), { embed: badEmbed })
    eq('失败不认领', r.stats.adopted, 0)
    assert(r.warnings.some((w) => w.includes('embedding 失败')), '记了降级 warning')
  }

  // ── 7. 空 focus → 零调用 ───────────────────────────────────────────
  {
    const r = await reconcileUpdates(db, root, [nodeA], new Set(), { embed })
    eq('空 focus 不比对', r.stats.compared, 0)
  }

  console.log(`✓ reconcile-update ${passed} 项断言全过（版本 v${RECONCILE_VERSION}）`)
} finally {
  closeDatabase()
}
