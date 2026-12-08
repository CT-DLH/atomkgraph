// 存量优化检测的纯逻辑测试：重名分组 / 扁平化 / 过深链。
// 运行：npx tsx scripts/test-kg-optimizer.ts

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { analyzeGraph, MERGE_SIMILARITY, CONTAINER_EMPTY_CHARS, DEEP_CHAIN_MIN } from '../../packages/core/src/ingest/kg-optimizer.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) { passed++; return }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const db = openDatabase(':memory:')
const now = '2026-01-01 00:00:00'
const add = (id: string, title: string, parent: string | null, content: string): void => {
  db.prepare('INSERT INTO knowledge (knowledge_id,title,content,parent_id,create_time,update_time) VALUES (?,?,?,?,?,?)')
    .run(id, title, content, parent, now, now)
}
add('root', '根', null, '')
try {
  // ── 1. 完全重复 → merge ──────────────────────────────────────────────
  {
    const body = 'CSMA/CD 用载波监听检测冲突，退避后重传。'.repeat(6)
    add('a1', '协议A', 'root', body)
    add('a2', '协议A', 'root', body)
    const r = analyzeGraph(db)
    const g = r.duplicates.find((d) => d.key === '协议a')
    assert(Boolean(g), '识别出重名组')
    eq('100% 相似判 merge', g!.action, 'merge')
    assert(g!.similarity >= 0.99, `相似度接近 1（实际 ${g!.similarity}）`)
  }

  // ── 2. 同名但正文不同 → rename（不合并）─────────────────────────────────
  {
    add('b1', '滑动窗口', 'root', '发送窗口机制讲述如何连续发送帧。'.repeat(4))
    add('b2', '滑动窗口', 'root', '接收窗口负责筛选合法序号并滑动。'.repeat(4))
    const r = analyzeGraph(db)
    const g = r.duplicates.find((d) => d.key === '滑动窗口')
    assert(Boolean(g), '识别出同名组')
    eq('同名不同正文判 rename', g!.action, 'rename')
    assert(g!.similarity < MERGE_SIMILARITY, `相似度低于合并阈值（实际 ${g!.similarity}）`)
  }

  // ── 3. 中英括注归一：同名不同写法算一组 ────────────────────────────────
  {
    add('c1', '字符计数法', 'root', '计数字段表示帧长。'.repeat(5))
    add('c2', '字符计数法（Character Counting Method）', 'root', '另一种讲述。'.repeat(5))
    const r = analyzeGraph(db)
    const g = r.duplicates.find((d) => d.nodes.some((n) => n.knowledge_id === 'c1'))
    assert(Boolean(g), '中英双版本归一为一组')
    eq('组内两个节点', g!.nodes.length, 2)
  }

  // ── 4. 扁平化：单子节点容器 ────────────────────────────────────────────
  {
    add('d1', '空壳容器', 'root', '')
    add('d2', '唯一孩子', 'd1', '正文内容')
    const r = analyzeGraph(db)
    const f = r.flatten.find((x) => x.container.knowledge_id === 'd1')
    assert(Boolean(f), '识别单子节点容器')
    eq('无实质正文可直接提升', f!.containerHasContent, false)
  }
  {
    add('e1', '有内容容器', 'root', '这是一段有实质内容的导读，超过阈值。'.repeat(3))
    add('e2', '孩子', 'e1', '正文')
    const r = analyzeGraph(db)
    const f = r.flatten.find((x) => x.container.knowledge_id === 'e1')
    assert(Boolean(f), '识别有内容的单子节点容器')
    eq('有内容需上提', f!.containerHasContent, true)
  }
  {
    // 两个孩子不算扁平化候选
    add('f1', '双孩子容器', 'root', '')
    add('f2', '孩子甲', 'f1', 'a')
    add('f3', '孩子乙', 'f1', 'b')
    const r = analyzeGraph(db)
    eq('双孩子不是扁平化候选', r.flatten.some((x) => x.container.knowledge_id === 'f1'), false)
  }

  // ── 5. 过深链：连续单子节点 ────────────────────────────────────────────
  {
    add('g1', '层1', 'root', '')
    add('g2', '层2', 'g1', '')
    add('g3', '层3', 'g2', '')
    add('g4', '层4', 'g3', '正文')
    const r = analyzeGraph(db)
    const chain = r.deepChains.find((c) => c.ids.includes('g1'))
    assert(Boolean(chain), '识别过深链')
    assert(chain!.depth >= DEEP_CHAIN_MIN, `链深达标（实际 ${chain!.depth}）`)

    // 3 层单子链是正常稀疏形态（主题→子主题→具体方法），不该被当成缺陷
    add('h1', '稀1', 'root', '')
    add('h2', '稀2', 'h1', '')
    add('h3', '稀3', 'h2', '正文')
    const r2 = analyzeGraph(db)
    eq(
      '3 层单子链不算过深',
      r2.deepChains.some((c) => c.ids.includes('h1')),
      false,
    )
  }

  // ── 6. 阈值常量合理 ────────────────────────────────────────────────────
  assert(MERGE_SIMILARITY > 0 && MERGE_SIMILARITY < 1, '合并阈值在 (0,1)')
  assert(CONTAINER_EMPTY_CHARS > 0 && DEEP_CHAIN_MIN >= 2, '扁平化/深度阈值合理')

  console.log(`✓ kg-optimizer ${passed} 项断言全过`)
} finally {
  closeDatabase()
}
